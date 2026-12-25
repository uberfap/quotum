use chrono::Utc;
use quotum_core::{
    CompanionObservationPayload, get_or_create_pairing_token, ingest_companion_payload,
    load_companion_store, save_companion_store,
};
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum IncomingMessage {
    Hello {
        #[serde(default)]
        version: Option<String>,
        #[serde(default)]
        pairing_token: Option<String>,
    },
    Ping {
        #[serde(default)]
        pairing_token: Option<String>,
    },
    Observation {
        #[serde(default)]
        pairing_token: Option<String>,
        #[serde(flatten)]
        payload: CompanionObservationPayload,
    },
}

#[derive(Debug, Serialize)]
struct OutgoingMessage {
    #[serde(rename = "type")]
    kind: &'static str,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    paired: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ingested: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid native message length: {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(Some(buf))
}

fn write_frame<W: Write>(writer: &mut W, msg: &OutgoingMessage) -> io::Result<()> {
    let bytes = serde_json::to_vec(msg)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let len = (bytes.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(&bytes)?;
    writer.flush()
}

fn token_matches(expected: &str, provided: Option<&str>) -> bool {
    let Some(provided) = provided else {
        return false;
    };
    if expected.is_empty() || provided.len() != expected.len() {
        return false;
    }
    // Constant-time comparison
    let mut diff = 0u8;
    for (a, b) in expected.bytes().zip(provided.bytes()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn handle_message(raw: &[u8], expected_token: &str) -> OutgoingMessage {
    let msg: IncomingMessage = match serde_json::from_slice(raw) {
        Ok(m) => m,
        Err(e) => {
            return OutgoingMessage {
                kind: "error",
                ok: false,
                paired: None,
                ingested: None,
                message: Some(format!("invalid message: {e}")),
            };
        }
    };

    match msg {
        IncomingMessage::Hello {
            version,
            pairing_token,
        } => {
            let paired = token_matches(expected_token, pairing_token.as_deref());
            if paired {
                let mut store = load_companion_store();
                store.last_heartbeat_at = Some(Utc::now());
                if let Some(v) = version {
                    store.extension_version = Some(v);
                }
                let _ = save_companion_store(&store);
            }
            OutgoingMessage {
                kind: "hello_ack",
                ok: true,
                paired: Some(paired),
                ingested: None,
                message: Some(if paired {
                    "paired with quotum".into()
                } else {
                    "pairing token required — copy it from quotum Settings".into()
                }),
            }
        }
        IncomingMessage::Ping { pairing_token } => {
            let paired = token_matches(expected_token, pairing_token.as_deref());
            if paired {
                let mut store = load_companion_store();
                store.last_heartbeat_at = Some(Utc::now());
                let _ = save_companion_store(&store);
            }
            OutgoingMessage {
                kind: "pong",
                ok: true,
                paired: Some(paired),
                ingested: None,
                message: None,
            }
        }
        IncomingMessage::Observation {
            pairing_token,
            payload,
        } => {
            if !token_matches(expected_token, pairing_token.as_deref()) {
                return OutgoingMessage {
                    kind: "ack",
                    ok: false,
                    paired: Some(false),
                    ingested: Some(0),
                    message: Some("unpaired companion — check pairing token in quotum".into()),
                };
            }
            let mut store = load_companion_store();
            let count = ingest_companion_payload(&mut store, payload);
            match save_companion_store(&store) {
                Ok(()) => OutgoingMessage {
                    kind: "ack",
                    ok: true,
                    paired: Some(true),
                    ingested: Some(count),
                    message: Some(format!("recorded {count} observations")),
                },
                Err(e) => OutgoingMessage {
                    kind: "error",
                    ok: false,
                    paired: Some(true),
                    ingested: Some(0),
                    message: Some(format!("failed to persist observation: {e}")),
                },
            }
        }
    }
}

fn main() {
    let expected_token = get_or_create_pairing_token().unwrap_or_default();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    while let Ok(Some(frame)) = read_frame(&mut reader) {
        let reply = handle_message(&frame, &expected_token);
        if write_frame(&mut writer, &reply).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn roundtrip_native_messaging_frame() {
        let msg = OutgoingMessage {
            kind: "pong",
            ok: true,
            paired: Some(true),
            ingested: None,
            message: None,
        };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).unwrap();
        let mut cursor = Cursor::new(buf);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        let val: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(val["type"], "pong");
        assert_eq!(val["paired"], true);
    }

    #[test]
    fn rejects_unpaired_observation() {
        let raw = br#"{"type":"observation","pairing_token":"wrong","provider":"gemini","observed_at":"2026-12-25T12:00:00Z","source":"test","windows":[]}"#;
        let reply = handle_message(raw, "qtm-expected");
        assert!(!reply.ok);
        assert_eq!(reply.paired, Some(false));
    }
}
