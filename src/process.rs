#[cfg(windows)]
mod platform {
    use anyhow::{ensure, Result};
    use serde_json::{json, Value};
    use std::{io, os::windows::process::CommandExt, path::PathBuf, process::Command};
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        System::Threading::{
            GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
            WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        },
    };

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn open(pid: u32, extra: u32) -> Result<Option<Handle>> {
        let h = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | extra,
                0,
                pid,
            )
        };
        if !h.is_null() {
            return Ok(Some(Handle(h)));
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
            return Ok(None);
        }
        Err(err.into())
    }
    fn from_handle(h: &Handle) -> Result<Value> {
        let signal = unsafe { WaitForSingleObject(h.0, 0) };
        if signal == WAIT_OBJECT_0 {
            return Ok(Value::Null);
        }
        ensure!(
            signal == WAIT_TIMEOUT,
            "无法读取进程等待状态：{}",
            io::Error::last_os_error()
        );
        let mut born: FILETIME = unsafe { std::mem::zeroed() };
        let mut exit = born;
        let mut kernel = born;
        let mut user = born;
        ensure!(
            unsafe { GetProcessTimes(h.0, &mut born, &mut exit, &mut kernel, &mut user) } != 0,
            "无法读取 Windows 进程创建时间：{}",
            io::Error::last_os_error()
        );
        let mut storage = vec![0u16; 32768];
        let mut length = storage.len() as u32;
        ensure!(
            unsafe { QueryFullProcessImageNameW(h.0, 0, storage.as_mut_ptr(), &mut length) } != 0,
            "无法识别 Windows 执行文件：{}",
            io::Error::last_os_error()
        );
        let image = String::from_utf16(&storage[..length as usize])?;
        let ticks = ((born.dwHighDateTime as u64) << 32) | born.dwLowDateTime as u64;
        Ok(json!({"born":format!("{ticks}"),"image":image}))
    }
    pub fn inspect(pid: u32) -> Result<Value> {
        match open(pid, 0)? {
            Some(h) => from_handle(&h),
            None => Ok(Value::Null),
        }
    }
    pub fn same_image(v: &Value) -> Result<bool> {
        let Some(image) = v["image"].as_str() else {
            return Ok(false);
        };
        Ok(PathBuf::from(image).canonicalize()? == std::env::current_exe()?.canonicalize()?)
    }
    pub fn terminate_fixture(pid: u32, expected_birth: &str) -> Result<()> {
        let Some(h) = open(pid, PROCESS_TERMINATE)? else {
            anyhow::bail!("隔离监看进程已退出");
        };
        let probe = from_handle(&h)?;
        ensure!(
            probe["born"] == expected_birth && same_image(&probe)?,
            "隔离监看进程身份已变"
        );
        ensure!(
            unsafe { TerminateProcess(h.0, 1) } != 0,
            "无法结束隔离监看进程：{}",
            io::Error::last_os_error()
        );
        ensure!(
            unsafe { WaitForSingleObject(h.0, 5000) } == WAIT_OBJECT_0,
            "隔离监看进程未退出"
        );
        Ok(())
    }
    pub fn hidden(cmd: &mut Command) {
        cmd.creation_flags(0x08000000);
    }
}

#[cfg(windows)]
pub use platform::*;
