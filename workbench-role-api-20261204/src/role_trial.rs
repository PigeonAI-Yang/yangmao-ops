use crate::{invalid, ApiResult};
use anyhow::{bail, Context, Result};
use axum::{extract::{Request, State}, http::{header, Method, StatusCode}, middleware::Next,
    response::{IntoResponse, Response}};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Arc};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Role {
    Writer,
    FactCheck,
    Brand,
    Ceo,
}
impl Role {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Writer => "写手",
            Self::FactCheck => "校对",
            Self::Brand => "品牌终审",
            Self::Ceo => "CEO",
        }
    }

    pub(crate) fn require(self, expected: Role) -> ApiResult<()> {
        if self != expected {
            return Err(denied("已认证的岗位无权办理此动作"));
        }
        Ok(())
    }

    pub(crate) fn check_actor(self, actor: &str) -> ApiResult<()> {
        if self.name() != actor.trim() {
            return Err(denied("声明的 actor 与已认证的岗位不符"));
        }
        Ok(())
    }
}

pub(crate) fn denied(message: &str) -> crate::ApiError {
    invalid(StatusCode::FORBIDDEN, message)
}

pub(crate) struct Trial {
    roles: Vec<([u8; 32], Role)>,
    queue_regression: bool,
}

impl Trial {
    pub(crate) fn load(db: &Path, port: u16, isolated: bool, daily: bool, queue_regression: bool) -> Result<Arc<Self>> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/role-api-trials").canonicalize()?;
        let db = db.canonicalize()?;
        if !cfg!(debug_assertions) || !isolated || !daily || port == 8774 || port == 0
            || !db.starts_with(root) || db.file_name().and_then(|n| n.to_str()) != Some("trial.sqlite3")
        {
            bail!("岗位试车只允许调试版、非 8774、隔离副本 target/role-api-trials/.../trial.sqlite3");
        }
        let mut roles = Vec::new();
        for (key, role) in [
            ("WRITER", Role::Writer), ("FACT_CHECK", Role::FactCheck), ("BRAND", Role::Brand), ("CEO", Role::Ceo),
        ] {
            let secret = std::env::var(format!("YANGMAO_TRIAL_{key}")).context("缺少试车凭据")?;
            if secret.len() != 64 || !secret.bytes().all(|b| b.is_ascii_hexdigit()) {
                bail!("试车凭据必须是 32 字节随机值的十六进制编码");
            }
            let digest: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
            if roles.iter().any(|(existing, _)| *existing == digest) {
                bail!("试车岗位不能共用凭据");
            }
            roles.push((digest, role));
        }
        Ok(Arc::new(Self{roles,queue_regression}))
    }
}

fn permitted(method: &Method, path: &str, queue_regression: bool) -> bool {
    let path = path.split('/').collect::<Vec<_>>();
    match (method, path.as_slice()) {
        (&Method::PUT, ["", "api", "days", _, "drafts", _, "x"])
        | (&Method::POST, ["", "api", "days", _, "drafts", _, "x", "workflow"])
        | (&Method::POST, ["", "api", "days", _, "role-work"]) => true,
        (&Method::POST, ["", "api", "days", _, "drafts", _, "x", "x-handoff", _]) => queue_regression,
        _ => false,
    }
}

pub(crate) async fn gate(State(trial): State<Arc<Trial>>, mut request: Request, next: Next) -> Response {
    if request.method() == Method::GET || request.method() == Method::HEAD {
        return next.run(request).await;
    }
    if !permitted(request.method(), request.uri().path(), trial.queue_regression) {
        return denied("试车未授权此写入口").into_response();
    }

    let role = request.headers().get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "))
        .filter(|token| token.len() == 64)
        .and_then(|token| {
            let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
            trial.roles.iter().find_map(|(expected, role)| {
                let difference = digest.iter().zip(expected).fold(0u8, |n, (a,b)| n | (a ^ b));
                (difference == 0).then_some(*role)
            })
        });
    let Some(role) = role else {
        return invalid(StatusCode::UNAUTHORIZED, "缺少有效的试车身份").into_response();
    };
    request.extensions_mut().insert(role);
    next.run(request).await
}
