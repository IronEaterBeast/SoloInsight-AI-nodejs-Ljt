Add-Type -AssemblyName PresentationFramework

[console]::beep(1000,500)
Start-Sleep -Milliseconds 200
[console]::beep(1200,500)

[System.Windows.MessageBox]::Show(
    "Codex tasks have completed successfully.",
    "Codex Notification"
)