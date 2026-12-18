//! Local fixture for contrib/pi-handoff. Use a fresh, private pi_session database.

use std::{env, error::Error};

use centaur_session_core::{HarnessType, SandboxCapabilities, SandboxRepoCacheAccess, ThreadKey};
use centaur_session_sqlx::{PgSessionStore, TextSearchBackend, migration_list};
use serde_json::json;
use sqlx::{PgPool, postgres::PgConnectOptions};

// Use Centaur's embedded session schema without the unrelated search and ETL extensions.
async fn init_session_schema(pool: &PgPool) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    if !sqlx::query_scalar::<_, bool>("select to_regclass('sessions') is not null")
        .fetch_one(&mut *tx)
        .await?
    {
        for migration in migration_list(TextSearchBackend::Postgres) {
            if matches!(migration.version, 1..=6 | 24 | 31..=35 | 37 | 46 | 47 | 51 | 52 | 57 | 62)
            {
                sqlx::raw_sql(migration.sql).execute(&mut *tx).await?;
            }
        }
    }
    tx.commit().await
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let socket = args.next().ok_or("missing PostgreSQL socket directory")?;
    let sandbox = args.next().ok_or("missing sandbox")?;
    let principal = args.next().unwrap_or_else(|| "prn_demo".into());
    if !matches!(sandbox.as_str(), "a" | "b")
        || principal.trim().is_empty()
        || args.next().is_some()
    {
        return Err("usage: pi_handoff_session <socket-dir> <a|b> [principal]".into());
    }
    let options = PgConnectOptions::new_without_pgpass()
        .socket(socket)
        .port(5432)
        .username("pi_demo")
        .database("pi_session");
    let store = PgSessionStore::new(PgPool::connect_with(options).await?);
    let thread = ThreadKey::parse("slack:demo:100.001")?;
    let capabilities = SandboxCapabilities {
        repo_cache: SandboxRepoCacheAccess::None,
        observability_enabled: false,
    };

    if sandbox == "a" {
        init_session_schema(store.pool()).await?;
        let session = store
            .create_or_get_session(
                &thread,
                &HarnessType::Pi,
                None,
                json!({}),
                Default::default(),
            )
            .await?;
        if session.sandbox_id.as_deref() == Some("b") {
            return Err("cannot return to the old sandbox".into());
        }
        store
            .bind_iron_control_principal(&thread, &principal)
            .await?;
    }

    // Recovery must load an existing binding. Never create or rebind a session on b.
    let before = store.get_session(&thread).await?;
    let count: i64 = sqlx::query_scalar("select count(*) from sessions")
        .fetch_one(store.pool())
        .await?;
    if count != 1
        || before.harness_type != HarnessType::Pi
        || before.iron_control_principal.as_deref() != Some(principal.as_str())
        || !matches!(
            (sandbox.as_str(), before.sandbox_id.as_deref()),
            ("a", None | Some("a")) | ("b", Some("a" | "b"))
        )
        || (before.sandbox_id.is_some()
            && before.sandbox_capabilities.as_ref() != Some(&capabilities))
    {
        return Err("unexpected session, principal, or sandbox assignment".into());
    }
    store
        .update_sandbox_assignment(&thread, &sandbox, &capabilities)
        .await?;
    let after = store.get_session(&thread).await?;
    if after.created_at != before.created_at
        || after.harness_type != before.harness_type
        || after.harness_thread_id != before.harness_thread_id
        || after.iron_control_principal != before.iron_control_principal
        || after.sandbox_id.as_deref() != Some(sandbox.as_str())
        || after.sandbox_capabilities != Some(capabilities)
    {
        return Err("session changed during sandbox assignment".into());
    }
    println!(
        "{}",
        json!({
            "thread": after.thread_key,
            "harness": after.harness_type,
            "sandbox": after.sandbox_id,
            "principal": after.iron_control_principal
        })
    );
    Ok(())
}
