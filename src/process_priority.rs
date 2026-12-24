//! Task Scheduler starts its children at priority 7: below-normal CPU, low
//! I/O and low memory priority. Under heavy disk reads from other programs the
//! service then waits tens of seconds for a single page while it holds the only
//! writer, or fails to open the database at all. Serve at normal priority
//! regardless of what launched us.
#[cfg(windows)]
pub(crate) fn restore_normal() {
    use std::ffi::c_void;
    use windows_sys::Wdk::System::Threading::ProcessIoPriority;
    use windows_sys::Win32::Foundation::{HANDLE, NTSTATUS};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, ProcessMemoryPriority, SetPriorityClass, SetProcessInformation,
        MEMORY_PRIORITY_INFORMATION, MEMORY_PRIORITY_NORMAL, NORMAL_PRIORITY_CLASS,
    };
    // windows-sys only binds the query half of this pair.
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtSetInformationProcess(process: HANDLE, class: i32, value: *const c_void, len: u32) -> NTSTATUS;
    }
    let io: u32 = 2; // IoPriorityNormal
    let memory = MEMORY_PRIORITY_INFORMATION { MemoryPriority: MEMORY_PRIORITY_NORMAL };
    // Best effort: a refused call leaves the inherited priority and is logged.
    unsafe {
        let me = GetCurrentProcess();
        if SetPriorityClass(me, NORMAL_PRIORITY_CLASS) == 0 {
            eprintln!("[priority] cpu: {}", std::io::Error::last_os_error());
        }
        if SetProcessInformation(me, ProcessMemoryPriority, (&raw const memory).cast::<c_void>(),
            size_of::<MEMORY_PRIORITY_INFORMATION>() as u32) == 0 {
            eprintln!("[priority] memory: {}", std::io::Error::last_os_error());
        }
        let status = NtSetInformationProcess(me, ProcessIoPriority,
            (&raw const io).cast::<c_void>(), size_of::<u32>() as u32);
        if status < 0 {
            eprintln!("[priority] io: ntstatus {status:#x}");
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn restore_normal() {}
