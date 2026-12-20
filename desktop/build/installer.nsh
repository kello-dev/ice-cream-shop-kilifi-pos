; Preserves custom --user-data-dir arguments on Desktop and Start Menu shortcuts across NSIS upgrades,
; and enforces a WAL-safe, integrity-checked pre-upgrade SQLite backup before modifying an existing install.

!macro customInit
  InitPluginsDir
  File "/oname=$PLUGINSDIR\backupManager.cjs" "${PROJECT_DIR}\backupManager.cjs"
  File "/oname=$PLUGINSDIR\profileResolver.cjs" "${PROJECT_DIR}\profileResolver.cjs"
  File "/oname=$PLUGINSDIR\nsisBackupRunner.cjs" "${PROJECT_DIR}\nsisBackupRunner.cjs"

  nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$sh = New-Object -ComObject WScript.Shell; foreach ($$p in @(\"$DESKTOP\${PRODUCT_NAME}.lnk\", \"$SMPROGRAMS\${PRODUCT_NAME}.lnk\")) { if (Test-Path $$p) { $$a = $$sh.CreateShortcut($$p).Arguments; if ($$a -match \"--user-data-dir\") { Set-Content -Path \"$PLUGINSDIR\saved-shortcut-args.txt\" -Value $$a -NoNewline -Encoding UTF8; break } } }"'

  ${If} ${FileExists} "$INSTDIR\${PRODUCT_NAME}.exe"
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
    nsExec::ExecToStack '"$INSTDIR\${PRODUCT_NAME}.exe" "$PLUGINSDIR\nsisBackupRunner.cjs" "--saved-shortcut-args-file=$PLUGINSDIR\saved-shortcut-args.txt" "--app-data-dir=$APPDATA" "--local-app-data-dir=$LOCALAPPDATA" "--flag-file=$PLUGINSDIR\preupgrade-backup-done.flag"'
    Pop $0
    Pop $1
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", i 0)'
    ${If} $0 != "0"
      MessageBox MB_OK|MB_ICONSTOP "Pre-upgrade SQLite database backup failed or failed integrity verification. Installation has been aborted to protect your data.$\r$\n$\r$\nDetails: $1" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ${IfNot} ${FileExists} "$PLUGINSDIR\preupgrade-backup-done.flag"
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
    nsExec::ExecToStack '"$INSTDIR\${PRODUCT_NAME}.exe" "$PLUGINSDIR\nsisBackupRunner.cjs" "--saved-shortcut-args-file=$PLUGINSDIR\saved-shortcut-args.txt" "--app-data-dir=$APPDATA" "--local-app-data-dir=$LOCALAPPDATA" "--flag-file=$PLUGINSDIR\preupgrade-backup-done.flag"'
    Pop $0
    Pop $1
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", i 0)'
    ${If} $0 != "0"
      MessageBox MB_OK|MB_ICONSTOP "Pre-upgrade SQLite database backup failed or failed integrity verification. Installation has been aborted to protect your data.$\r$\n$\r$\nDetails: $1" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  IfFileExists "$PLUGINSDIR\saved-shortcut-args.txt" 0 +2
    nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$saved = Get-Content -Path \"$PLUGINSDIR\saved-shortcut-args.txt\" -Raw -Encoding UTF8; if ($$saved) { $$sh = New-Object -ComObject WScript.Shell; foreach ($$p in @(\"$DESKTOP\${PRODUCT_NAME}.lnk\", \"$SMPROGRAMS\${PRODUCT_NAME}.lnk\")) { if (Test-Path $$p) { $$sc = $$sh.CreateShortcut($$p); $$sc.Arguments = $$saved.Trim(); $$sc.Save() } } }"'
!macroend
