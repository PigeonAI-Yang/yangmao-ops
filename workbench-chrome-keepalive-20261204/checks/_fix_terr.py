path=r'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src=open(path,encoding='utf-8').read()
src=src.replace('true, &expires, now)','true, Some(expires.as_str()), now)',1)
# into_response 需要 axum::response::IntoResponse trait
src=src.replace('use axum::{\n    extract::{Path, Query, State},\n    http::{header, HeaderMap, StatusCode},\n    response::{Json, Response},\n};',
'use axum::{\n    extract::{Path, Query, State},\n    http::{header, HeaderMap, StatusCode},\n    response::{IntoResponse, Json, Response},\n};',1)
open(path,'w',encoding='utf-8').write(src)
print('fixed two errors')
