//! Account management: signed-in devices, revocation and account deletion.

use crate::{
    auth::{SignedIn, same_origin, session_token, token_hash},
    *,
};
use axum::{extract::Path, extract::State, http::HeaderMap, routing::delete};
use rusqlite::params;

fn scope(account: &Account, h: &HeaderMap) -> ApiResult<()> {
    if h.get("x-olymp-account").and_then(|v| v.to_str().ok()) == Some(&account.id) {
        Ok(())
    } else {
        Err(ApiError::Forbidden)
    }
}

#[derive(Serialize)]
struct Device {
    id: String,
    device: String,
    current: bool,
    online: bool,
}

async fn devices(
    State(s): State<AppState>,
    SignedIn(a): SignedIn,
    h: HeaderMap,
) -> ApiResult<Json<Vec<Device>>> {
    scope(&a, &h)?;
    let current = token_hash(session_token(&h).unwrap());
    let online = s.relay.online(&a.id);
    let sessions = s.db.with(|db| {
        let mut query = db.prepare(
            "SELECT token_hash,device FROM sessions WHERE account=? AND expires>? ORDER BY rowid",
        )?;
        query
            .query_map(params![a.id, now()], |row| {
                let id: String = row.get(0)?;
                Ok(Device {
                    current: id == current,
                    online: online.contains(&id),
                    device: row.get(1)?,
                    id,
                })
            })?
            .collect()
    })?;
    Ok(Json(sessions))
}

async fn revoke(
    State(s): State<AppState>,
    SignedIn(a): SignedIn,
    h: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    scope(&a, &h)?;
    same_origin(&h)?;
    let removed = s.db.with(|db| {
        db.execute(
            "DELETE FROM sessions WHERE account=? AND token_hash=?",
            params![a.id, id],
        )
    })?;
    if removed == 0 {
        return Err(ApiError::Missing);
    }
    s.relay.close_session(&id);
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_account(
    State(s): State<AppState>,
    SignedIn(a): SignedIn,
    h: HeaderMap,
) -> ApiResult<StatusCode> {
    scope(&a, &h)?;
    same_origin(&h)?;
    s.db.with(|db| {
        let tx = db.unchecked_transaction()?;
        tx.execute("DELETE FROM sessions WHERE account=?", [&a.id])?;
        tx.execute("DELETE FROM accounts WHERE id=?", [&a.id])?;
        tx.commit()
    })?;
    s.relay.close_account(&a.id);
    Ok(StatusCode::NO_CONTENT)
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/devices", get(devices))
        .route("/devices/{id}", delete(revoke))
        .route("/account", delete(remove_account))
        .route("/relay", get(relay::connect))
}
