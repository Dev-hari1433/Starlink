//! Band and link rate of this computer's Wi-Fi, as far as the system tells
//! without asking the user for access to their location.

/// What the radio agreed on with the router.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WifiLink {
    /// In MHz; 2400 or 5000 when only the band is known.
    pub frequency_mhz: Option<u32>,
    /// Real transfers reach about half to two thirds of it.
    pub megabits: Option<u32>,
}

/// Highest link rate that exists on 2.4 GHz in practice.
#[cfg(any(windows, test))]
const MAX_2_4_GHZ: u32 = 600;

/// The low channel numbers exist on 2.4 and on 6 GHz. Only the speed can tell
/// those apart.
#[cfg(any(windows, test))]
fn band(channel: u32, megabits: Option<u32>) -> Option<u32> {
    match channel {
        0 => None,
        1..=14 if megabits.is_some_and(|rate| rate <= MAX_2_4_GHZ) => Some(2400),
        1..=14 => None,
        _ => Some(5000),
    }
}

/// `None` without a connected Wi-Fi, and on systems other than Windows.
#[cfg(not(windows))]
pub fn wifi_link() -> Option<WifiLink> {
    None
}

/// `None` without a connected Wi-Fi.
#[cfg(windows)]
pub fn wifi_link() -> Option<WifiLink> {
    use netdev::interface::types::InterfaceType;
    let wifi = netdev::get_interfaces().into_iter().find(|interface| {
        interface.if_type == InterfaceType::Wireless80211
            && interface.is_oper_up()
            && !interface.ipv4_addrs().is_empty()
            // The virtual adapters for hotspots carry another network.
            && !interface.friendly_name.as_deref().is_some_and(|name| name.contains('*'))
    })?;
    let megabits = wifi
        .transmit_speed
        .map(|bits| (bits / 1_000_000) as u32)
        .filter(|rate| (1..100_000).contains(rate));
    Some(WifiLink {
        frequency_mhz: system::channel().and_then(|channel| band(channel, megabits)),
        megabits,
    })
}

/// Keeps the Wi-Fi of a computer on its channel. Windows leaves it about once a
/// minute to look for other networks, and every transfer pauses meanwhile.
#[must_use]
#[derive(Debug)]
pub struct SteadyWifi(
    #[cfg(windows)]
    #[allow(dead_code)]
    Option<system::Steady>,
);

/// Lasts until the answer is dropped. Does nothing on other systems.
pub fn steady_wifi() -> SteadyWifi {
    SteadyWifi(
        #[cfg(windows)]
        system::Steady::start(),
    )
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod system {
    use std::{ffi::c_void, mem, ptr};

    use windows_sys::{
        Win32::{
            Foundation::{FreeLibrary, HANDLE, HMODULE},
            NetworkManagement::WiFi::{
                WLAN_INTERFACE_INFO, WLAN_INTERFACE_INFO_LIST, wlan_interface_state_connected,
                wlan_intf_opcode_background_scan_enabled, wlan_intf_opcode_channel_number,
                wlan_intf_opcode_media_streaming_mode,
            },
            System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
        },
        core::GUID,
        s, w,
    };

    type Open = unsafe extern "system" fn(u32, *const c_void, *mut u32, *mut HANDLE) -> u32;
    type Close = unsafe extern "system" fn(HANDLE, *const c_void) -> u32;
    type Enumerate =
        unsafe extern "system" fn(HANDLE, *const c_void, *mut *mut WLAN_INTERFACE_INFO_LIST) -> u32;
    type Query = unsafe extern "system" fn(
        HANDLE,
        *const GUID,
        i32,
        *const c_void,
        *mut u32,
        *mut *mut c_void,
        *mut i32,
    ) -> u32;
    type Set = unsafe extern "system" fn(
        HANDLE,
        *const GUID,
        i32,
        u32,
        *const c_void,
        *const c_void,
    ) -> u32;
    type Free = unsafe extern "system" fn(*const c_void);

    /// An open connection to the Wi-Fi service. The settings of a program end
    /// with its connection.
    #[derive(Debug)]
    pub struct Steady {
        library: HMODULE,
        client: HANDLE,
        close: Close,
    }

    // SAFETY: both handles may be used from any thread.
    unsafe impl Send for Steady {}
    // SAFETY: nothing but `drop` uses them.
    unsafe impl Sync for Steady {}

    impl Drop for Steady {
        fn drop(&mut self) {
            // SAFETY: both were opened by `start` and are closed only here.
            unsafe {
                (self.close)(self.client, ptr::null());
                FreeLibrary(self.library);
            }
        }
    }

    impl Steady {
        pub fn start() -> Option<Self> {
            // SAFETY: a constant, terminated name, looked up in System32 only.
            let library = unsafe {
                LoadLibraryExW(
                    w!("wlanapi.dll"),
                    ptr::null_mut(),
                    LOAD_LIBRARY_SEARCH_SYSTEM32,
                )
            };
            if library.is_null() {
                return None;
            }
            // SAFETY: loaded above; it stays loaded while the answer lives.
            let steady = unsafe { Self::apply(library) };
            if steady.is_none() {
                // SAFETY: nothing of the library is in use.
                unsafe { FreeLibrary(library) };
            }
            steady
        }

        /// # Safety
        /// `library` must be a loaded `wlanapi.dll`.
        unsafe fn apply(library: HMODULE) -> Option<Self> {
            // SAFETY: as in `ask`. Both settings take a 32-bit BOOL.
            unsafe {
                let open: Open = mem::transmute(GetProcAddress(library, s!("WlanOpenHandle"))?);
                let close: Close = mem::transmute(GetProcAddress(library, s!("WlanCloseHandle"))?);
                let enumerate: Enumerate =
                    mem::transmute(GetProcAddress(library, s!("WlanEnumInterfaces"))?);
                let set: Set = mem::transmute(GetProcAddress(library, s!("WlanSetInterface"))?);
                let free: Free = mem::transmute(GetProcAddress(library, s!("WlanFreeMemory"))?);
                let (mut version, mut client) = (0, ptr::null_mut());
                if open(2, ptr::null(), &mut version, &mut client) != 0 {
                    return None;
                }
                let mut list: *mut WLAN_INTERFACE_INFO_LIST = ptr::null_mut();
                if enumerate(client, ptr::null(), &mut list) == 0 && !list.is_null() {
                    let first = (&raw const (*list).InterfaceInfo).cast();
                    let adapters: &[WLAN_INTERFACE_INFO] =
                        std::slice::from_raw_parts(first, (*list).dwNumberOfItems as usize);
                    for adapter in adapters {
                        let settings = [
                            (wlan_intf_opcode_background_scan_enabled, 0i32),
                            (wlan_intf_opcode_media_streaming_mode, 1i32),
                        ];
                        for (setting, value) in settings {
                            let result = set(
                                client,
                                &adapter.InterfaceGuid,
                                setting,
                                mem::size_of::<i32>() as u32,
                                (&raw const value).cast(),
                                ptr::null(),
                            );
                            tracing::debug!(setting, result, "steady Wi-Fi");
                        }
                    }
                    free(list.cast());
                }
                Some(Self {
                    library,
                    client,
                    close,
                })
            }
        }
    }

    /// Channel of the connected Wi-Fi. Loaded at run time, because Windows
    /// Server and some other editions come without this library.
    pub fn channel() -> Option<u32> {
        // SAFETY: a constant, terminated name, looked up in System32 only.
        let library = unsafe {
            LoadLibraryExW(
                w!("wlanapi.dll"),
                ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if library.is_null() {
            return None;
        }
        // SAFETY: the library stays loaded until the call has returned.
        let channel = unsafe { ask(library) };
        // SAFETY: loaded above, and nothing of it is in use any more.
        unsafe { FreeLibrary(library) };
        channel
    }

    /// # Safety
    /// `library` must be a loaded `wlanapi.dll`.
    unsafe fn ask(library: HMODULE) -> Option<u32> {
        // SAFETY: the signatures are those of the documented functions. All
        // pointers refer to live values, and lists are read within the length
        // that the system gives, before they are freed.
        unsafe {
            let open: Open = mem::transmute(GetProcAddress(library, s!("WlanOpenHandle"))?);
            let close: Close = mem::transmute(GetProcAddress(library, s!("WlanCloseHandle"))?);
            let enumerate: Enumerate =
                mem::transmute(GetProcAddress(library, s!("WlanEnumInterfaces"))?);
            let query: Query = mem::transmute(GetProcAddress(library, s!("WlanQueryInterface"))?);
            let free: Free = mem::transmute(GetProcAddress(library, s!("WlanFreeMemory"))?);

            let (mut version, mut client) = (0, ptr::null_mut());
            if open(2, ptr::null(), &mut version, &mut client) != 0 {
                return None;
            }
            let mut list: *mut WLAN_INTERFACE_INFO_LIST = ptr::null_mut();
            let mut channel = None;
            if enumerate(client, ptr::null(), &mut list) == 0 && !list.is_null() {
                let first = (&raw const (*list).InterfaceInfo).cast();
                let adapters: &[WLAN_INTERFACE_INFO] =
                    std::slice::from_raw_parts(first, (*list).dwNumberOfItems as usize);
                for adapter in adapters {
                    if adapter.isState != wlan_interface_state_connected {
                        continue;
                    }
                    let (mut size, mut data) = (0, ptr::null_mut());
                    let result = query(
                        client,
                        &adapter.InterfaceGuid,
                        wlan_intf_opcode_channel_number,
                        ptr::null(),
                        &mut size,
                        &mut data,
                        ptr::null_mut(),
                    );
                    if result == 0 && !data.is_null() {
                        if size as usize >= mem::size_of::<u32>() {
                            channel = Some(data.cast::<u32>().read_unaligned());
                        }
                        free(data);
                        break;
                    }
                }
                free(list.cast());
            }
            close(client, ptr::null());
            channel
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channels_name_the_band() {
        assert_eq!(band(6, Some(72)), Some(2400));
        assert_eq!(band(36, Some(433)), Some(5000));
        // Channel 5 of 6 GHz, at a speed that 2.4 GHz does not reach.
        assert_eq!(band(5, Some(2402)), None);
        assert_eq!(band(0, None), None);
        let _ = wifi_link();
        drop(steady_wifi());
    }
}
