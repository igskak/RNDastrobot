"""
API endpoints for video call sessions (LiveKit).
Astrologer-facing: create/manage call rooms, start/stop recording.
Client-facing: join via token (unauthenticated).
Webhook: LiveKit egress events.
"""
import hashlib
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request, status
from loguru import logger
from pydantic import BaseModel, model_validator
from sqlalchemy import inspect
from sqlalchemy.orm import Session

from app.auth.dependencies import AuthContext, create_audit_event, require_auth
from app.database.connection import get_db
from app.database.models import Astrologer, CallSession, Consultation, Person, User
from app.api.routes.call_session_utils import TERMINAL_CALL_SESSION_STATUSES
from app.services.livekit_service import livekit_service, EGRESS_FAILURE_STATUSES, EGRESS_COMPLETE_STATUS
from app.services.storage_service import storage_service
from app.services.processing_pipeline import run_post_call_pipeline
from app.services.entitlements_service import FEATURE_CALLS, FEATURE_RECORDING, assert_feature_enabled
from app.services.person_profile_service import ensure_chart_person
from app.services.call_session_lifecycle import close_abandoned_call_sessions

router = APIRouter(prefix="/call-sessions")

_JOIN_BASE_URL = os.getenv("CONSULTATION_JOIN_BASE_URL", "")
_JOIN_TOKEN_TTL_HOURS = int(os.getenv("JOIN_TOKEN_TTL_HOURS", "24"))


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _build_join_url(token: str, request: Request) -> str:
    base = _JOIN_BASE_URL.rstrip("/") if _JOIN_BASE_URL else str(request.base_url).rstrip("/")
    return f"{base}/call/{token}"


def _ensure_session_access(db: Session, auth: AuthContext, session_id: UUID) -> CallSession:
    cs = db.query(CallSession).filter(CallSession.id == session_id).first()
    if not cs or cs.astrologer_id != auth.astrologer.id:
        raise HTTPException(status_code=404, detail="Call session not found")
    return cs


def _serialize(cs: CallSession, join_url: Optional[str] = None, user=None) -> dict:
    client_name = None
    if user:
        client_name = f"{user.first_name or ''} {user.last_name or ''}".strip() or None
    d = {
        "client_name": client_name,
        "id": str(cs.id),
        "person_id": str(cs.person_id) if cs.person_id else None,
        "chart_id": str(cs.chart_id or cs.user_id) if (cs.chart_id or cs.user_id) else None,
        "user_id": str(cs.user_id) if cs.user_id else None,
        "astrologer_id": str(cs.astrologer_id),
        "consultation_id": str(cs.consultation_id) if cs.consultation_id else None,
        "livekit_room_name": cs.livekit_room_name,
        "call_status": cs.call_status,
        "started_at": cs.started_at.isoformat() if cs.started_at else None,
        "ended_at": cs.ended_at.isoformat() if cs.ended_at else None,
        "duration_seconds": cs.duration_seconds,
        "astrologer_consent_at": cs.astrologer_consent_at.isoformat() if cs.astrologer_consent_at else None,
        "client_consent_at": cs.client_consent_at.isoformat() if cs.client_consent_at else None,
        "recording_started_at": cs.recording_started_at.isoformat() if cs.recording_started_at else None,
        "client_join_token_expires_at": cs.client_join_token_expires_at.isoformat() if cs.client_join_token_expires_at else None,
        "audio_storage_path": cs.audio_storage_path,
        "transcript_text": cs.transcript_text,
        "transcript_segments": cs.transcript_segments,
        "summary_text": cs.summary_text,
        "key_points": cs.key_points,
        "client_facing_summary": cs.client_facing_summary,
        # Summarizer v1 (§4). NULL on legacy/summary_failed rows — UI falls back to legacy fields.
        "summary_json": cs.summary_json,
        "summary_schema_version": cs.summary_schema_version,
        "summary_error": cs.summary_error,
        "client_report_edited": cs.client_report_edited,
        "client_report_shared_at": cs.client_report_shared_at.isoformat() if cs.client_report_shared_at else None,
        "processing_error": cs.processing_error,
        "created_at": cs.created_at.isoformat() if cs.created_at else None,
    }
    if join_url:
        d["join_url"] = join_url
    return d


# ---------------------------------------------------------------------------
# Astrologer — CRUD + call management
# ---------------------------------------------------------------------------

class CallSessionCreate(BaseModel):
    person_id: Optional[UUID] = None
    chart_id: Optional[UUID] = None
    user_id: Optional[UUID] = None  # deprecated chart id
    consultation_id: Optional[UUID] = None

    @model_validator(mode="after")
    def require_person_or_legacy_chart(self):
        if self.person_id is None and self.user_id is None:
            raise ValueError("person_id is required")
        return self


class CallSessionList(BaseModel):
    user_id: Optional[UUID] = None


@router.post("", status_code=status.HTTP_201_CREATED, summary="Create a new call session")
def create_call_session(
    payload: CallSessionCreate,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    requested_chart_id = payload.chart_id or payload.user_id
    user = None
    if requested_chart_id is not None:
        user = db.query(User).filter(
            User.user_id == requested_chart_id,
            User.astrologer_id == auth.astrologer.id,
        ).first()
        if not user:
            raise HTTPException(status_code=404, detail="Chart not found")
    persons_table_available = inspect(db.get_bind()).has_table("persons")
    legacy_schema_without_persons = payload.user_id is not None and not persons_table_available
    if payload.person_id is None and payload.user_id is not None and user is not None and user.person_id is None and persons_table_available:
        logger.warning("Deprecated chart-based call write auto-created Person: chart_id={}", user.user_id)
        ensure_chart_person(db, user)
    person_id = payload.person_id or (user.person_id if user else None)
    if person_id is None and not legacy_schema_without_persons:
        raise HTTPException(status_code=422, detail="A client profile is required")
    person = None
    if person_id is not None:
        person = db.query(Person).filter(
            Person.person_id == person_id,
            Person.astrologer_id == auth.astrologer.id,
        ).first()
        if person is None:
            raise HTTPException(status_code=404, detail="Client profile not found")
    if person is not None and user is not None and user.person_id != person.person_id:
        raise HTTPException(status_code=422, detail="Chart is not owned by this client profile")
    if user is None and person is not None and person.primary_chart_id:
        user = db.query(User).filter(
            User.user_id == person.primary_chart_id,
            User.person_id == person.person_id,
            User.astrologer_id == auth.astrologer.id,
        ).first()

    # Optionally verify consultation ownership
    if payload.consultation_id:
        c = db.query(Consultation).filter(
            Consultation.id == payload.consultation_id,
            Consultation.astrologer_id == auth.astrologer.id,
        ).first()
        if not c:
            raise HTTPException(status_code=404, detail="Consultation not found")

    # Generate client join token
    raw_token = secrets.token_urlsafe(32)
    token_hash = _hash_token(raw_token)
    expires_at = _utcnow() + timedelta(hours=_JOIN_TOKEN_TTL_HOURS)

    cs = CallSession(
        astrologer_id=auth.astrologer.id,
        person_id=person.person_id if person else None,
        chart_id=user.user_id if user else None,
        user_id=user.user_id if user else None,
        consultation_id=payload.consultation_id,
        livekit_room_name=livekit_service.generate_room_name(str(UUID(int=0))),  # temp — refreshed after insert
        client_join_token_hash=token_hash,
        client_join_token_expires_at=expires_at,
        call_status="created",
    )
    db.add(cs)
    db.flush()  # Get the UUID

    # Set the real room name now that we have the ID
    cs.livekit_room_name = livekit_service.generate_room_name(str(cs.id))
    db.commit()
    db.refresh(cs)

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.create",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )

    join_url = _build_join_url(raw_token, request)
    return _serialize(cs, join_url=join_url)


@router.get("", summary="List call sessions for a client or all sessions")
def list_call_sessions(
    request: Request,
    person_id: Optional[UUID] = None,
    user_id: Optional[UUID] = None,
    include_non_terminal: bool = Query(
        False,
        description="Include active, created, and processing sessions in the response",
    ),
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    q = db.query(CallSession).filter(CallSession.astrologer_id == auth.astrologer.id)
    if person_id:
        q = q.filter(CallSession.person_id == person_id)
    elif user_id:
        q = q.filter(CallSession.user_id == user_id)
    if not include_non_terminal:
        q = q.filter(CallSession.call_status.in_(TERMINAL_CALL_SESSION_STATUSES))
    sessions = q.order_by(CallSession.created_at.desc()).all()
    close_abandoned_call_sessions(db, sessions)
    return [_serialize(cs) for cs in sessions]


@router.get("/{session_id}", summary="Get a single call session")
def get_call_session(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)
    close_abandoned_call_sessions(db, [cs])
    user = db.query(User).filter(User.user_id == cs.user_id).first() if cs.user_id else None
    person = db.query(Person).filter(Person.person_id == cs.person_id).first() if cs.person_id else None
    payload = _serialize(cs, user=user)
    if person:
        payload["client_name"] = person.display_name or f"{person.first_name or ''} {person.last_name or ''}".strip() or payload["client_name"]
    return payload


@router.post("/{session_id}/token", summary="Get astrologer LiveKit token")
def get_astrologer_token(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    close_abandoned_call_sessions(db, [cs])
    if cs.call_status not in ("created", "active"):
        raise HTTPException(status_code=410, detail="This call has ended")

    if not livekit_service.is_configured():
        raise HTTPException(status_code=503, detail="Video call service not configured")

    astrologer = auth.astrologer
    display_name = f"{astrologer.first_name or ''} {astrologer.last_name or ''}".strip() or "Astrologer"

    token = livekit_service.generate_astrologer_token(
        room_name=cs.livekit_room_name,
        astrologer_id=str(astrologer.id),
        display_name=display_name,
    )

    return {
        "token": token,
        "livekit_url": os.getenv("LIVEKIT_URL", ""),
        "room_name": cs.livekit_room_name,
        "call_status": cs.call_status,
    }


class ConnectionReport(BaseModel):
    outcome: Literal["connected", "token", "sdk", "signal", "timeout", "media", "cancelled", "confirm"]


@router.post("/{session_id}/connection")
def report_connection(
    session_id: UUID, payload: ConnectionReport, request: Request,
    db: Session = Depends(get_db), auth: AuthContext = Depends(require_auth),
):
    """Only a ready host starts the clock. Never store raw SDK errors or URLs."""
    cs = _ensure_session_access(db, auth, session_id)
    close_abandoned_call_sessions(db, [cs])
    connected = payload.outcome == "connected"
    if connected and cs.call_status == "active":
        return {"call_status": "active"}
    if cs.call_status != "created":
        raise HTTPException(status_code=409, detail="Call is no longer pending")
    now = _utcnow()
    values = ({"call_status": "active", "started_at": now} if connected else
              {"call_status": "ended", "ended_at": now})
    changed = db.query(CallSession).filter(
        CallSession.id == session_id, CallSession.call_status == "created",
    ).update(values, synchronize_session=False)
    if not changed:
        raise HTTPException(status_code=409, detail="Call state changed")
    db.commit()
    create_audit_event(
        db, request, actor_id=auth.astrologer.id,
        action=f"call_session.connection.{payload.outcome}",
        resource_type="call_session", resource_id=str(session_id),
        result="success" if connected else "failure",
    )
    return {"call_status": values["call_status"]}


@router.post("/{session_id}/consent", summary="Record astrologer recording consent")
def astrologer_consent(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    if cs.astrologer_consent_at:
        return {"message": "Consent already recorded", "call_status": cs.call_status}

    cs.astrologer_consent_at = _utcnow()
    db.commit()

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.astrologer_consent",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )

    return {
        "message": "Consent recorded",
        "both_consented": cs.client_consent_at is not None,
        "call_status": cs.call_status,
    }


@router.post("/{session_id}/start-recording", summary="Start audio recording (requires both consents)")
async def start_recording(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    assert_feature_enabled(auth.astrologer, FEATURE_RECORDING, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    if cs.call_status != "active" or cs.recording_started_at:
        raise HTTPException(status_code=409, detail="This session cannot start a new recording")

    if not cs.astrologer_consent_at:
        raise HTTPException(status_code=400, detail="Astrologer recording consent required first")

    if not cs.client_consent_at:
        raise HTTPException(status_code=400, detail="Client recording consent required first")

    if not livekit_service.is_configured():
        raise HTTPException(status_code=503, detail="Video call service not configured")

    astrologer = auth.astrologer
    client_identity = cs.person_id or cs.user_id
    expected_storage_path = livekit_service.build_storage_path(
        call_session_id=str(cs.id),
        astrologer_id=str(astrologer.id),
        user_id=str(client_identity),
    )
    egress_id = await livekit_service.start_audio_egress(
        room_name=cs.livekit_room_name,
        call_session_id=str(cs.id),
        astrologer_id=str(astrologer.id),
        user_id=str(client_identity),
    )

    cs.livekit_egress_id = egress_id
    # Keep expected path even before webhook arrives, so manual reprocess remains possible.
    cs.audio_storage_path = cs.audio_storage_path or expected_storage_path
    cs.recording_started_at = _utcnow()
    db.commit()

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.recording_start",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )

    return {"message": "Recording started", "egress_id": egress_id}


@router.post("/{session_id}/stop-recording", summary="Stop audio recording")
async def stop_recording(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    assert_feature_enabled(auth.astrologer, FEATURE_RECORDING, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    if not cs.livekit_egress_id:
        raise HTTPException(status_code=400, detail="No active recording")

    await livekit_service.stop_egress(cs.livekit_egress_id)

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.recording_stop",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )

    return {"message": "Recording stopped"}


@router.post("/{session_id}/end", summary="End the call and trigger post-processing")
async def end_call(
    session_id: UUID,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    if cs.ended_at or cs.call_status == "ended":
        return {"message": "Call already ended", "call_status": cs.call_status}

    now = _utcnow()
    # Recording processing may already have started while the room was open.
    if cs.call_status in ("active", "created"):
        cs.call_status = "ended"
    cs.ended_at = now
    if cs.started_at:
        cs.duration_seconds = int((now - cs.started_at).total_seconds())

    # Stop egress if still running
    if cs.livekit_egress_id:
        try:
            await livekit_service.stop_egress(cs.livekit_egress_id)
        except Exception as e:
            logger.warning(f"Could not stop egress on call end: {e}")

    db.commit()

    # Clean up LiveKit room in background
    room_name = cs.livekit_room_name
    background_tasks.add_task(_cleanup_room, room_name)

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.end",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )

    return {
        "message": "Call ended",
        "call_status": cs.call_status,
        "duration_seconds": cs.duration_seconds,
    }


@router.get("/{session_id}/audio-url", summary="Get a signed URL for the recorded audio (1 hr TTL)")
def get_audio_url(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    assert_feature_enabled(auth.astrologer, FEATURE_RECORDING, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)
    if not cs.audio_storage_path:
        raise HTTPException(status_code=404, detail="No recording available yet")
    if not storage_service.is_configured():
        raise HTTPException(status_code=503, detail="Storage service not configured")
    try:
        url = storage_service.get_signed_url(cs.audio_storage_path, expires_in=3600)
        return {"url": url, "expires_in": 3600}
    except Exception as e:
        logger.error(f"Could not generate audio URL for session {session_id}: {e}")
        raise HTTPException(status_code=500, detail="Could not generate audio URL")


@router.post("/{session_id}/reprocess", summary="Re-trigger post-call pipeline (for failed/stuck sessions)")
async def reprocess_call(
    session_id: UUID,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    assert_feature_enabled(auth.astrologer, FEATURE_CALLS, plan_code=auth.effective_plan_code)
    assert_feature_enabled(auth.astrologer, FEATURE_RECORDING, plan_code=auth.effective_plan_code)
    cs = _ensure_session_access(db, auth, session_id)

    if not cs.audio_storage_path:
        raise HTTPException(status_code=400, detail="No audio recording available to process")

    if cs.call_status == "processing":
        raise HTTPException(status_code=400, detail="Session is already being processed")

    cs.call_status      = "processing"
    cs.processing_error = None
    db.commit()

    background_tasks.add_task(run_post_call_pipeline, cs.id)

    create_audit_event(
        db, request,
        actor_id=auth.astrologer.id,
        action="call_session.reprocess",
        resource_type="call_session",
        resource_id=str(cs.id),
        result="success",
    )
    return {"message": "Reprocessing started", "call_status": "processing"}


# ---------------------------------------------------------------------------
# Dev-only — simulate a completed consultation from a transcript (no LiveKit/AssemblyAI)
# ---------------------------------------------------------------------------

class DevSimulateRequest(BaseModel):
    user_id: UUID
    transcript: str


@router.post("/dev/simulate-summary", summary="DEV: run a transcript through the summarizer pipeline")
def dev_simulate_summary(
    payload: DevSimulateRequest,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    """Skips the video/recording/transcription stack and feeds a transcript straight
    into the summarize → persist → memory steps. Guarded: dev only, never production."""
    dev_on = os.getenv("ENABLE_DEV_BOOTSTRAP", "").strip().lower() in {"1", "true", "yes", "on"}
    if not dev_on or os.getenv("APP_ENV", "development").lower() == "production":
        raise HTTPException(status_code=403, detail="Dev simulate is disabled")

    user = db.query(User).filter(
        User.user_id == payload.user_id, User.astrologer_id == auth.astrologer.id
    ).first()
    if not user:
        raise HTTPException(status_code=404, detail="Client not found")
    if user.person_id is None:
        raise HTTPException(status_code=422, detail="A client profile is required")
    if not payload.transcript.strip():
        raise HTTPException(status_code=422, detail="transcript is required")

    from app.services.processing_pipeline import (
        _store_immutable_transcript, _summarize_with_retry, _append_ai_memory,
    )
    from app.services.consultation_summary import SummaryValidationError

    cs = CallSession(
        astrologer_id=auth.astrologer.id,
        user_id=user.user_id,
        person_id=user.person_id,
        chart_id=user.user_id,
        livekit_room_name=f"dev-{secrets.token_hex(8)}",
        call_status="processing",
        transcript_text=payload.transcript,
        started_at=_utcnow(),
        ended_at=_utcnow(),
    )
    db.add(cs)
    db.commit()

    _store_immutable_transcript(db, cs, payload.transcript, [])
    astro_name = f"{auth.astrologer.first_name or ''} {auth.astrologer.last_name or ''}".strip() or "Astrologer"
    client_name = f"{user.first_name or ''} {user.last_name or ''}".strip() or "Client"
    try:
        result = _summarize_with_retry(
            transcript_text=payload.transcript, segments=[],
            session_id=str(cs.id), client_id=str(cs.person_id or cs.user_id),
            astrologer_name=astro_name, client_name=client_name,
        )
    except (SummaryValidationError, ValueError, RuntimeError) as e:
        cs.call_status = "summary_failed"
        cs.summary_error = str(e)[:500]
        db.commit()
        raise HTTPException(status_code=502, detail=f"Summary failed: {e}")

    sj = result["summary"]
    cs.summary_json = sj
    cs.summary_schema_version = sj.get("schema_version", "1.0")
    cs.ai_model_used = result.get("model")
    cs.client_report_edited = sj.get("client_facing_report", {}).get("text", "")
    cs.call_status = "completed"
    db.commit()
    _append_ai_memory(db, cs, sj.get("memory_entries_to_append", []))

    return {"session_id": str(cs.id), "call_status": "completed", "tokens": result.get("tokens")}


# ---------------------------------------------------------------------------
# Summarizer v1 — client-facing report draft (review → edit → copy/share)
# ---------------------------------------------------------------------------

class ReportEditRequest(BaseModel):
    text: str


@router.patch("/{session_id}/report", summary="Save the edited client-facing report draft")
def save_report_draft(
    session_id: UUID,
    payload: ReportEditRequest,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    cs = _ensure_session_access(db, auth, session_id)  # 404 on cross-tenant
    cs.client_report_edited = payload.text
    db.commit()
    return {"message": "Report draft saved", "client_report_edited": cs.client_report_edited}


@router.post("/{session_id}/report/shared", summary="Mark the client report as shared (copy)")
def mark_report_shared(
    session_id: UUID,
    request: Request,
    db: Session = Depends(get_db),
    auth: AuthContext = Depends(require_auth),
):
    cs = _ensure_session_access(db, auth, session_id)
    cs.client_report_shared_at = _utcnow()
    db.commit()
    return {"message": "Marked shared", "client_report_shared_at": cs.client_report_shared_at.isoformat()}


# ---------------------------------------------------------------------------
# Client join (unauthenticated — token-based)
# ---------------------------------------------------------------------------

class ClientJoinRequest(BaseModel):
    token: str
    display_name: Optional[str] = None


@router.post("/join", summary="Client joins a call via token (unauthenticated)")
def client_join(payload: ClientJoinRequest, db: Session = Depends(get_db)):
    token_hash = _hash_token(payload.token)
    cs = db.query(CallSession).filter(
        CallSession.client_join_token_hash == token_hash
    ).first()

    if not cs:
        raise HTTPException(status_code=404, detail="Invalid or expired call link")

    now = _utcnow()
    if cs.client_join_token_expires_at and cs.client_join_token_expires_at < now:
        raise HTTPException(status_code=410, detail="Call link has expired")

    if cs.call_status not in ("created", "active"):
        raise HTTPException(status_code=410, detail="This call has ended")

    if not livekit_service.is_configured():
        raise HTTPException(status_code=503, detail="Video call service not configured")

    # Fetch names for display
    user = db.query(User).filter(User.user_id == cs.user_id).first() if cs.user_id else None
    person = db.query(Person).filter(Person.person_id == cs.person_id).first() if cs.person_id else None
    astrologer = db.query(Astrologer).filter(Astrologer.id == cs.astrologer_id).first()

    client_name = payload.display_name
    if not client_name and person:
        client_name = person.display_name or f"{person.first_name or ''} {person.last_name or ''}".strip() or "Client"
    if not client_name and user:
        client_name = f"{user.first_name or ''} {user.last_name or ''}".strip() or "Client"

    astrologer_name = ""
    if astrologer:
        astrologer_name = f"{astrologer.first_name or ''} {astrologer.last_name or ''}".strip() or "Astrologer"

    lk_token = livekit_service.generate_client_token(
        room_name=cs.livekit_room_name,
        user_id=str(cs.person_id or cs.user_id),
        display_name=client_name or "Client",
    )

    return {
        "session_id": str(cs.id),
        "token": lk_token,
        "livekit_url": os.getenv("LIVEKIT_URL", ""),
        "room_name": cs.livekit_room_name,
        "call_status": cs.call_status,
        "astrologer_name": astrologer_name,
        "client_name": client_name,
        "recording_active": cs.recording_started_at is not None,
    }


@router.post("/join/{raw_token}/consent", summary="Client gives recording consent")
def client_consent(raw_token: str, db: Session = Depends(get_db)):
    token_hash = _hash_token(raw_token)
    cs = db.query(CallSession).filter(
        CallSession.client_join_token_hash == token_hash
    ).first()

    if not cs:
        raise HTTPException(status_code=404, detail="Invalid call link")

    if cs.client_consent_at:
        return {"message": "Consent already recorded", "both_consented": cs.astrologer_consent_at is not None}

    cs.client_consent_at = _utcnow()
    db.commit()

    return {
        "message": "Consent recorded",
        "both_consented": cs.astrologer_consent_at is not None,
    }


# ---------------------------------------------------------------------------
# LiveKit webhook
# ---------------------------------------------------------------------------

@router.post("/webhooks/livekit", summary="LiveKit webhook receiver", include_in_schema=False)
async def livekit_webhook(
    request: Request,
    background_tasks: BackgroundTasks,
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    body = await request.body()
    try:
        event = livekit_service.verify_webhook(body, authorization or "")
    except ValueError as e:
        logger.warning(f"LiveKit webhook signature invalid: {e}")
        raise HTTPException(status_code=401, detail="Invalid webhook signature")

    event_type = getattr(event, "event", None)
    logger.info(f"LiveKit webhook event: {event_type}")

    # Room finished — auto-end any session still active (handles unexpected disconnects)
    if event_type == "room_finished":
        room = getattr(event, "room", None)
        if room:
            cs = db.query(CallSession).filter(
                CallSession.livekit_room_name == room.name,
                CallSession.call_status.in_(["created", "active"]),
            ).first()
            if cs:
                now = _utcnow()
                cs.call_status = "ended"
                cs.ended_at    = now
                if cs.started_at:
                    cs.duration_seconds = int((now - cs.started_at).total_seconds())
                db.commit()
                logger.info(f"Room finished — auto-ended session {cs.id}")

    # Egress ended — terminal state. Only EGRESS_COMPLETE means the audio file
    # actually landed in storage; FAILED/ABORTED/LIMIT_REACHED (e.g. Supabase
    # HTTP 413 EntityTooLarge on oversized recordings) must be surfaced as a
    # failure instead of running the pipeline against a file that isn't there.
    if event_type == "egress_ended":
        egress = getattr(event, "egress_info", None)
        if egress:
            cs = db.query(CallSession).filter(
                CallSession.livekit_egress_id == egress.egress_id
            ).first()
            if cs:
                egress_status = getattr(egress, "status", None)

                if egress_status in EGRESS_FAILURE_STATUSES:
                    egress_error = (getattr(egress, "error", "") or "").strip()
                    detail = egress_error or f"egress ended with status {egress_status}"
                    logger.error(f"Egress failed for call session {cs.id}: {detail}")
                    # Don't clobber a session that already completed (e.g. via reprocess).
                    if cs.call_status != "completed":
                        cs.call_status = "failed"
                        cs.processing_error = f"Recording failed: {detail}"[:500]
                    db.commit()
                    return {"ok": True}

                file_results = getattr(egress, "file_results", [])
                if file_results:
                    cs.audio_storage_path = file_results[0].filename
                    cs.audio_duration_seconds = int(getattr(egress, "duration", 0) / 1_000_000_000)
                db.commit()

                if cs.call_status in ("processing", "completed", "failed"):
                    logger.info(f"Duplicate egress_ended webhook — session {cs.id} already {cs.call_status}, skipping pipeline")
                elif egress_status == EGRESS_COMPLETE_STATUS:
                    logger.info(f"Egress completed for call session {cs.id} — queuing pipeline")
                    background_tasks.add_task(run_post_call_pipeline, cs.id)
                else:
                    logger.warning(f"Egress for session {cs.id} ended with non-terminal status {egress_status} — not queuing pipeline")

    return {"ok": True}


# ---------------------------------------------------------------------------
# Background helpers
# ---------------------------------------------------------------------------

async def _cleanup_room(room_name: str) -> None:
    try:
        await livekit_service.delete_room(room_name)
    except Exception as e:
        logger.warning(f"Room cleanup failed for {room_name}: {e}")
