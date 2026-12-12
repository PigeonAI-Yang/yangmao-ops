//! serve 机器级单例锁：站长 12-12 亲令（今日事故链实证 zombie 3612 与生产实例
//! 双存同握 833MB 库——hold_daily 文件锁被绕过后全程双写）。形状：
//! CreateMutexW 命名互斥体，键=规范化后的库路径 hash；已存在即秒退，
//! 先于一切初始化（hold_daily 文件锁保留为第二道）。
//! 非 Windows 平台编译期为无操作（开发机以外的目标平台无此需求）。
use anyhow::{bail, Result};
use std::path::Path;

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt as _;

#[cfg(windows)]
pub(crate) struct SingletonGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl Drop for SingletonGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

#[cfg(windows)]
pub(crate) fn acquire(db: &Path) -> Result<SingletonGuard> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let canonical = db.canonicalize().unwrap_or_else(|_| db.to_path_buf());
    let name = format!(
        "Global\\yangmao-ops-serve-{}",
        crate::md5hex::md5hex(canonical.to_string_lossy().to_lowercase().as_bytes())
    );
    let wide: Vec<u16> = std::ffi::OsStr::new(&name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
    if handle.is_null() {
        bail!("创建 serve 单例互斥体失败: {}", unsafe { GetLastError() });
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe {
            CloseHandle(handle);
        }
        bail!("单例冲突: yangmao-ops serve 已有一个实例在运行 (mutex={name})，本实例退出不做任何初始化");
    }
    Ok(SingletonGuard { handle })
}

#[cfg(not(windows))]
pub(crate) struct SingletonGuard;

#[cfg(not(windows))]
pub(crate) fn acquire(_db: &Path) -> Result<SingletonGuard> {
    Ok(SingletonGuard)
}