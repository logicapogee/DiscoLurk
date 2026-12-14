use std::ffi::{CString, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr;

pub const DISCLAIM_LAUNCHER_ENV: &str = "LURK_DISCLAIM_LAUNCHER";
pub const DISCLAIM_TARGET_ENV: &str = "LURK_DISCLAIM_TARGET";

type SetDisclaimFn = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;

extern "C" {
    fn _NSGetEnviron() -> *mut *mut *mut libc::c_char;
}

/// Replaces this process in-place with `target`, disclaiming macOS TCC responsibility so the
/// launched browser is attributed to its own bundle identity rather than DiscoLurk.
///
/// Must be called from `main()` before any threads or AppKit/Tauri state are initialized.
pub fn disclaim_exec(target: OsString) -> ! {
    let Ok(c_target) = CString::new(target.as_bytes()) else {
        eprintln!("disco-lurk: invalid {DISCLAIM_TARGET_ENV}");
        std::process::exit(127);
    };
    if c_target.as_bytes().is_empty() {
        eprintln!("disco-lurk: empty {DISCLAIM_TARGET_ENV}");
        std::process::exit(127);
    }

    // Clear the trigger variable before exec so the browser and its children never inherit it.
    std::env::remove_var(DISCLAIM_TARGET_ENV);

    let mut argv: Vec<CString> = Vec::new();
    argv.push(c_target.clone());
    for arg in std::env::args_os().skip(1) {
        match CString::new(arg.as_bytes()) {
            Ok(s) => argv.push(s),
            Err(_) => {
                eprintln!("disco-lurk: argument contains interior NUL byte");
                std::process::exit(127);
            }
        }
    }
    let mut argv_ptrs: Vec<*mut libc::c_char> = argv.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
    argv_ptrs.push(ptr::null_mut());

    // SAFETY: Single-threaded process entry; pointers remain valid across posix_spawn/execv.
    unsafe {
        let mut attr: libc::posix_spawnattr_t = ptr::null_mut();
        if libc::posix_spawnattr_init(&mut attr) == 0 {
            let sym = libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr());
            if !sym.is_null() {
                let setdisclaim: SetDisclaimFn = std::mem::transmute(sym);
                let _ = setdisclaim(&mut attr, 1);
            }
            if libc::posix_spawnattr_setflags(&mut attr, libc::POSIX_SPAWN_SETEXEC as libc::c_short) == 0 {
                let _ = libc::posix_spawn(
                    ptr::null_mut(),
                    c_target.as_ptr(),
                    ptr::null(),
                    &attr,
                    argv_ptrs.as_ptr(),
                    *_NSGetEnviron(),
                );
            }
            libc::posix_spawnattr_destroy(&mut attr);
        }
        libc::execv(c_target.as_ptr(), argv_ptrs.as_ptr() as *const *const libc::c_char);
    }

    let err = std::io::Error::last_os_error();
    eprintln!("disco-lurk: failed to exec {}: {err}", Path::new(&target).display());
    std::process::exit(127);
}
