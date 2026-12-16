// Copyright 2026 CheersAI
use crate::sensitive_terms;
use crate::{
    api_error, load_sensitive_terms, processing, Runtime, ENTERPRISE_RULE_IDS,
    SENSITIVE_TERMS_RULE_ID,
};
use engine_core::InputFormat;
use sha2::{Digest, Sha256};
use warp::{http::StatusCode, Filter, Rejection, Reply};

const PROTOCOL: &str = "cheersai-vault-note-v1";
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    text: String,
}

pub(super) fn routes(
    runtime: impl Filter<Extract = (Runtime,), Error = std::convert::Infallible>
        + Clone
        + Send
        + Sync
        + 'static,
    enabled: bool,
) -> impl Filter<Extract = (impl Reply,), Error = Rejection> + Clone {
    let guard = warp::path!("api" / "v1" / "note" / ..)
        .and(warp::header::optional::<String>("origin"))
        .and(warp::header::<String>("host"))
        .and_then(move |origin: Option<String>, host: String| async move {
            let local = host
                .parse::<std::net::SocketAddr>()
                .map(|a| a.ip().is_loopback())
                .unwrap_or(false);
            if enabled && local && origin.is_none() {
                Ok(())
            } else {
                Err(warp::reject::not_found())
            }
        })
        .untuple_one();
    let path = warp::path!("redaction");
    let probe = path
        .and(warp::get())
        .and(runtime.clone())
        .and_then(probe_handler);
    let redact = path
        .and(warp::post())
        .and(warp::body::content_length_limit(256 * 1024))
        .and(warp::body::json())
        .and(runtime.clone())
        .and_then(handle);
    let terms = warp::path!("sensitive-terms");
    let list = terms
        .and(warp::get())
        .and(warp::query::<sensitive_terms::ListQuery>())
        .and(runtime.clone())
        .and_then(sensitive_terms::list_handler);
    let create = terms
        .and(warp::post())
        .and(warp::body::content_length_limit(64 * 1024))
        .and(warp::body::json())
        .and(runtime)
        .and_then(sensitive_terms::create_handler);
    guard
        .and(probe.or(redact).or(list).or(create))
        .map(|reply| warp::reply::with_header(reply, "Cache-Control", "no-store"))
}

async fn probe_handler(runtime: Runtime) -> Result<impl Reply, Rejection> {
    let (_, version) = current_rules(&runtime).await?;
    Ok(warp::reply::json(
        &serde_json::json!({"protocol":PROTOCOL,"dictionary_version":version}),
    ))
}

// Hash exactly the enabled snapshot passed to the engine, even during concurrent edits.
async fn current_rules(runtime: &Runtime) -> Result<(Vec<String>, String), Rejection> {
    let mut rules: Vec<_> = ENTERPRISE_RULE_IDS.iter().map(|x| x.to_string()).collect();
    rules.push(SENSITIVE_TERMS_RULE_ID.into());
    let terms = load_sensitive_terms(runtime, &rules).await?;
    let snapshot = serde_json::to_string(&terms).map_err(|_| failed())?;
    let version = format!("{:x}", Sha256::digest(snapshot.as_bytes()));
    if let Some(entry) = processing::encode_sensitive_terms_snapshot_entry(&snapshot) {
        rules.push(entry);
    }
    Ok((rules, version))
}

fn failed() -> Rejection {
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "REDACTION_FAILED",
        "Text processing failed",
        false,
    )
}

async fn handle(req: Request, runtime: Runtime) -> Result<impl Reply, Rejection> {
    let (rules, version) = current_rules(&runtime).await?;
    let result = processing::process_input(processing::ProcessingInput {
        bytes: req.text.as_bytes(),
        input_format: InputFormat::Text,
        display_name: "note.txt",
        rule_ids: &rules,
        ocr_config: None,
    })
    .await
    .map_err(|_| failed())?;
    Ok(warp::reply::json(&serde_json::json!({
        "protocol":PROTOCOL,"redacted":true,"text":result.markdown,"mapping":result.mappings,
        "dictionary_version":version
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[tokio::test]
    async fn note_dictionary_version_tracks_the_masking_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let runtime =
            Runtime::initialize_without_workers(tmp.path().join("data"), crate::Limits::default())
                .await
                .unwrap();
        let api = routes(warp::any().map(move || runtime.clone()), true);
        let request = |path: &str| {
            warp::test::request()
                .path(path)
                .header("host", "127.0.0.1:8787")
        };
        let redact = "/api/v1/note/redaction";
        let terms = "/api/v1/note/sensitive-terms";
        assert!(request(terms)
            .header("origin", "http://localhost:5173")
            .filter(&api)
            .await
            .is_err());
        let before: Value =
            serde_json::from_slice(request(redact).reply(&api).await.body()).unwrap();
        let word = "NebulaQuartz";
        let created = request(terms)
            .method("POST")
            .json(&json!({"term":word,"category":"note-global"}))
            .reply(&api)
            .await;
        assert_eq!(created.status(), StatusCode::CREATED);
        let after: Value =
            serde_json::from_slice(request(redact).reply(&api).await.body()).unwrap();
        assert_ne!(before["dictionary_version"], after["dictionary_version"]);
        let reply = request(redact)
            .method("POST")
            .json(&json!({"text":word}))
            .reply(&api)
            .await;
        assert_eq!(reply.headers()["cache-control"], "no-store");
        let masked: Value = serde_json::from_slice(reply.body()).unwrap();
        assert_eq!(masked["dictionary_version"], after["dictionary_version"]);
        assert!(!masked["text"].as_str().unwrap().contains(word));
        assert_eq!(masked["mapping"][0]["original"], word);
    }
}
