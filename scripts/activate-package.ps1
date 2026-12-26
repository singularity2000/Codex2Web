param([Parameter(Mandatory = $true)][string]$AppId)
$ErrorActionPreference = 'Stop'
# For packages without an enabled execution alias, activate the registered
# desktop app with arguments. Directly starting the EXE loses package identity.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexPackageLauncher {
    [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
    private class ActivationManager { }

    [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IApplicationActivationManager {
        void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appId,
            [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
    }

    public static uint Launch(string appId, string arguments) {
        var manager = (IApplicationActivationManager)new ActivationManager();
        uint processId;
        manager.ActivateApplication(appId, arguments, 0, out processId);
        return processId;
    }
}
'@
[CodexPackageLauncher]::Launch($AppId, $env:C2W_LAUNCH_ARGS)
