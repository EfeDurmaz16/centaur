//! Local JSONL helper for a trusted handoff driver. Only the driver may select
//! a worker or mutate grants. Never forward sandbox input to this interface.
//! The fixture uses Centaur's effective upload lists without contacting Slack.

use std::io::{self, BufRead, Write};

use centaur_console_db::{
    areas::principals::{Grantee, destroy_slack_channel_permission},
    decode_oid, find_console_proxy, migrate, slack_channels,
};
use centaur_iron_control::{
    IronControlClient, Proxy, SessionRegistrar, SlackChannelPermissionInput,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::PgConnectOptions};

const THREAD: &str = "slack:demo:100.001";
const OUTPUT: &str = "C0DEMOWRITE";
const OTHER: &str = "C0DEMOOTHER";

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Start,
    Switch,
    Revoke,
    Check { worker: String, action: String },
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

async fn allowed(pool: &PgPool, proxy: &Proxy, principal: i64, channel: &str) -> Result<bool> {
    // Like proxy-sync, look up the bearer by digest. Keep the original proxy
    // and its token in memory so a stale request really retries that identity.
    let token = proxy.token.as_ref().ok_or("missing proxy token")?;
    let digest = hex::encode(Sha256::digest(token.as_bytes()));
    let id: Option<i64> = sqlx::query_scalar("SELECT id FROM proxies WHERE bearer_token_hash = $1")
        .bind(digest)
        .fetch_optional(pool)
        .await?;
    let Some(binding) = find_console_proxy(pool, &proxy.id).await? else {
        return Ok(false);
    };
    if id != Some(binding.id)
        || binding.principal_id != Some(principal)
        || binding.name != proxy.name
    {
        return Ok(false);
    }
    let grants = slack_channels(pool, principal, None).await?;
    Ok(grants.upload.iter().any(|granted| granted == channel))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let socket = std::env::args_os()
        .nth(1)
        .ok_or("expected private Postgres socket directory")?;
    let options = PgConnectOptions::new_without_pgpass()
        .socket(socket)
        .port(5432)
        .username("pi_demo")
        .database("pi_demo");
    let pool = PgPool::connect_with(options).await?;
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public')",
    )
    .fetch_one(&pool)
    .await?
    {
        return Err("requires an empty disposable pi_demo database".into());
    }
    migrate(&pool).await?;
    let client = IronControlClient::new(pool.clone());
    let registrar = SessionRegistrar::new(client.clone());
    let principal = registrar.register_session(THREAD, None).await?;
    let id = decode_oid("prn", &principal.id).ok_or("invalid principal id")?;
    let mut first: Option<Proxy> = None;
    let mut second: Option<Proxy> = None;
    for line in io::stdin().lock().lines() {
        let request = serde_json::from_str::<Request>(&line?);
        let permitted = match request {
            Ok(Request::Start) if first.is_none() => {
                client
                    .upsert_slack_channel_permission(
                        &principal.id,
                        &SlackChannelPermissionInput {
                            channel_id: OUTPUT.into(),
                            upload_enabled: true,
                            download_enabled: false,
                            history_enabled: false,
                        },
                    )
                    .await?;
                let proxy = client
                    .create_proxy("pi-a", &principal.id, None, Default::default())
                    .await?;
                let result = allowed(&pool, &proxy, id, OUTPUT).await?;
                first = Some(proxy);
                result
            }
            Ok(Request::Switch) if first.is_some() && second.is_none() => {
                let old = first.as_ref().ok_or("missing first proxy")?;
                client.delete_proxy(&old.id).await?;
                let current = registrar.resolve_session(THREAD, None, false).await?;
                if current.id != principal.id {
                    return Err("principal changed".into());
                }
                let proxy = client
                    .create_proxy("pi-b", &current.id, None, Default::default())
                    .await?;
                if proxy.id == old.id || allowed(&pool, old, id, OUTPUT).await? {
                    return Err("stale proxy still authorized".into());
                }
                let result = allowed(&pool, &proxy, id, OUTPUT).await?;
                second = Some(proxy);
                result
            }
            Ok(Request::Revoke) if first.is_some() => {
                destroy_slack_channel_permission(&pool, Grantee::Principal(id), OUTPUT)
                    .await
                    .map_err(|_| "failed to revoke upload")?;
                let active = second
                    .as_ref()
                    .or(first.as_ref())
                    .ok_or("missing active proxy")?;
                allowed(&pool, active, id, OUTPUT).await?
            }
            Ok(Request::Check { worker, action }) => {
                let proxy = match worker.as_str() {
                    "a" => first.as_ref(),
                    "b" => second.as_ref(),
                    _ => None,
                };
                match (proxy, action.as_str()) {
                    (Some(p), "write") => allowed(&pool, p, id, OUTPUT).await?,
                    (Some(p), "deny") => allowed(&pool, p, id, OTHER).await?,
                    _ => false,
                }
            }
            _ => {
                println!("{}", json!({"error": "invalid request or transition"}));
                io::stdout().flush()?;
                continue;
            }
        };
        println!(
            "{}",
            json!({"allowed": permitted, "principal": principal.id})
        );
        io::stdout().flush()?;
    }
    Ok(())
}
