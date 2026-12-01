param([ValidateSet('hibernate', 'sleep')][string]$Action)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class CrawlPower {
    [DllImport("powrprof.dll")]
    [return: MarshalAs(UnmanagedType.U1)]
    public static extern bool IsPwrHibernateAllowed();

    [DllImport("powrprof.dll")]
    [return: MarshalAs(UnmanagedType.U1)]
    public static extern bool IsPwrSuspendAllowed();

    [DllImport("powrprof.dll", SetLastError = true)]
    static extern byte SetSuspendState(byte hibernate, byte force, byte disableWake);

    // TOKEN_PRIVILEGES with exactly one LUID_AND_ATTRIBUTES.
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct Privileges { public uint Count; public long Luid; public uint Attributes; }

    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool LookupPrivilegeValue(string system, string name, out long luid);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref Privileges state,
        uint length, IntPtr previous, IntPtr returned);

    public static void Sleep() {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x28, out token)) throw new Win32Exception();
        try {
            var state = new Privileges { Count = 1, Attributes = 2 };
            if (!LookupPrivilegeValue(null, "SeShutdownPrivilege", out state.Luid)) throw new Win32Exception();
            if (!AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, IntPtr.Zero)
                || Marshal.GetLastWin32Error() != 0) throw new Win32Exception();
            if (SetSuspendState(0, 0, 0) == 0) throw new Win32Exception();
        } finally { CloseHandle(token); }
    }
}
"@

if ($Action -eq 'hibernate') {
    if (-not [CrawlPower]::IsPwrHibernateAllowed()) { exit 10 }
    & "$env:SystemRoot\System32\shutdown.exe" /h
    if ($LASTEXITCODE -ne 0) { exit 1 }
} else {
    if (-not [CrawlPower]::IsPwrSuspendAllowed()) { exit 11 }
    [CrawlPower]::Sleep()
}
