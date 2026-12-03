//! In-memory relay between the connected devices of one account.
//!
//! Nothing here touches disk: the server forwards opaque, end-to-end
//! encrypted frames and forgets them.

use crate::{AppState, auth::token_hash, now};
use axum::{
    extract::{
        State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    response::Response,
};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, mpsc};

const MAX_MESSAGE: usize = 16 << 20;
const QUEUE: usize = 32;
const PER_ACCOUNT: usize = 16;
const PING: Duration = Duration::from_secs(30);
const HELLO: Duration = Duration::from_secs(10);

/// Close codes the clients act on.
const SIGN_IN: u16 = 4001;
const MISMATCH: u16 = 4003;
const TOO_MANY: u16 = 4029;
const SLOW: u16 = 4008;

struct Peer {
    device: String,
    session: String,
    queue: mpsc::Sender<Message>,
    stop: Arc<Notify>,
    reason: Arc<AtomicU32>,
}

#[derive(Default)]
pub struct Relay {
    accounts: Mutex<HashMap<String, HashMap<u32, Peer>>>,
    next: AtomicU32,
}

impl Relay {
    /// Session hashes with at least one open relay connection.
    pub fn online(&self, account: &str) -> HashSet<String> {
        self.accounts
            .lock()
            .unwrap()
            .get(account)
            .map(|peers| peers.values().map(|p| p.session.clone()).collect())
            .unwrap_or_default()
    }
    /// Disconnect every connection of a revoked session.
    pub fn close_session(&self, session: &str) {
        for peers in self.accounts.lock().unwrap().values() {
            peers
                .values()
                .filter(|p| p.session == session)
                .for_each(|p| stop(p, SIGN_IN));
        }
    }
    /// Disconnect every connection of a deleted account.
    pub fn close_account(&self, account: &str) {
        if let Some(peers) = self.accounts.lock().unwrap().get(account) {
            peers.values().for_each(|p| stop(p, SIGN_IN));
        }
    }
    fn deliver(&self, account: &str, to: u32, frame: Message) {
        if let Some(peer) = self
            .accounts
            .lock()
            .unwrap()
            .get(account)
            .and_then(|p| p.get(&to))
        {
            send(peer, frame);
        }
    }
    fn broadcast(&self, account: &str, from: u32, frame: Message) {
        if let Some(peers) = self.accounts.lock().unwrap().get(account) {
            for (_, peer) in peers.iter().filter(|(id, _)| **id != from) {
                send(peer, frame.clone());
            }
        }
    }
}

fn stop(peer: &Peer, code: u16) {
    peer.reason.store(code as u32, Ordering::Relaxed);
    peer.stop.notify_one();
}

/// A receiver that cannot keep up is disconnected; it resynchronizes on reconnect.
fn send(peer: &Peer, frame: Message) {
    if peer.queue.try_send(frame).is_err() {
        stop(peer, SLOW);
    }
}

#[derive(Deserialize)]
struct Hello {
    token: String,
    account: String,
}

pub async fn connect(State(state): State<AppState>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| run(state, socket))
}

async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

/// The session's device label if the token is valid for this account.
fn authorize(state: &AppState, hello: &Hello) -> Result<(String, String), u16> {
    let session = token_hash(&hello.token);
    let row = state
        .db
        .with(|db| {
            db.query_row(
                "SELECT account,device FROM sessions WHERE token_hash=?1 AND expires>?2",
                params![session, now()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
        })
        .map_err(|_| SIGN_IN)?;
    match row {
        None => Err(SIGN_IN),
        Some((account, _)) if account != hello.account => Err(MISMATCH),
        Some((_, device)) => Ok((session, device)),
    }
}

fn valid(state: &AppState, session: &str) -> bool {
    state
        .db
        .with(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE token_hash=?1 AND expires>?2)",
                params![session, now()],
                |r| r.get::<_, bool>(0),
            )
        })
        .unwrap_or(false)
}

async fn run(state: AppState, mut socket: WebSocket) {
    let hello = match tokio::time::timeout(HELLO, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Hello>(&text).ok(),
        _ => None,
    };
    let Some(hello) = hello else {
        return close(socket, SIGN_IN, "Sign in again").await;
    };
    let (session, device) = match authorize(&state, &hello) {
        Ok(found) => found,
        Err(MISMATCH) => return close(socket, MISMATCH, "Account mismatch").await,
        Err(code) => return close(socket, code, "Sign in again").await,
    };
    let account = hello.account;
    let relay = &state.relay;
    let id = relay.next.fetch_add(1, Ordering::Relaxed) % (u32::MAX - 1) + 1;
    let (queue, mut inbox) = mpsc::channel(QUEUE);
    let stopped = Arc::new(Notify::new());
    let reason = Arc::new(AtomicU32::new(0));
    let others = {
        let mut accounts = relay.accounts.lock().unwrap();
        let peers = accounts.entry(account.clone()).or_default();
        if peers.len() >= PER_ACCOUNT {
            None
        } else {
            let others: Vec<_> = peers
                .iter()
                .map(|(peer, p)| json!({"peer": peer, "device": p.device}))
                .collect();
            peers.insert(
                id,
                Peer {
                    device: device.clone(),
                    session: session.clone(),
                    queue,
                    stop: stopped.clone(),
                    reason: reason.clone(),
                },
            );
            Some(others)
        }
    };
    let Some(others) = others else {
        return close(socket, TOO_MANY, "Too many connected devices").await;
    };
    relay.broadcast(
        &account,
        id,
        Message::Text(
            json!({"type":"join","peer":id,"device":device})
                .to_string()
                .into(),
        ),
    );
    let welcome = json!({"type":"welcome","peer":id,"peers":others}).to_string();
    let mut code = None;
    if socket.send(Message::Text(welcome.into())).await.is_ok() {
        let mut ping = tokio::time::interval(PING);
        ping.tick().await;
        loop {
            tokio::select! {
                incoming = socket.recv() => match incoming {
                    Some(Ok(Message::Binary(frame))) if frame.len() >= 4 => {
                        let to = u32::from_be_bytes(frame[..4].try_into().unwrap());
                        let mut out = Vec::with_capacity(frame.len());
                        out.extend_from_slice(&id.to_be_bytes());
                        out.extend_from_slice(&frame[4..]);
                        let out = Message::Binary(out.into());
                        if to == 0 {
                            relay.broadcast(&account, id, out);
                        } else if to != id {
                            relay.deliver(&account, to, out);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                },
                outgoing = inbox.recv() => match outgoing {
                    Some(frame) => if socket.send(frame).await.is_err() { break },
                    None => break,
                },
                _ = stopped.notified() => {
                    code = Some(reason.load(Ordering::Relaxed) as u16);
                    break;
                }
                _ = ping.tick() => {
                    if !valid(&state, &session) {
                        code = Some(SIGN_IN);
                        break;
                    }
                    if socket.send(Message::Ping(Default::default())).await.is_err() { break }
                }
            }
        }
    }
    {
        let mut accounts = relay.accounts.lock().unwrap();
        if let Some(peers) = accounts.get_mut(&account) {
            peers.remove(&id);
            if peers.is_empty() {
                accounts.remove(&account);
            }
        }
    }
    relay.broadcast(
        &account,
        id,
        Message::Text(json!({"type":"leave","peer":id}).to_string().into()),
    );
    match code {
        Some(SLOW) => close(socket, SLOW, "Connection too slow").await,
        Some(code) => close(socket, code, "Sign in again").await,
        None => {}
    }
}
