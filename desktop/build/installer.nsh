; Preserves custom --user-data-dir arguments on Desktop and Start Menu shortcuts across NSIS upgrades.

!macro customInit
  InitPluginsDir
  nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$sh = New-Object -ComObject WScript.Shell; foreach ($$p in @(\"$DESKTOP\${PRODUCT_NAME}.lnk\", \"$SMPROGRAMS\${PRODUCT_NAME}.lnk\")) { if (Test-Path $$p) { $$a = $$sh.CreateShortcut($$p).Arguments; if ($$a -match \"--user-data-dir\") { Set-Content -Path \"$PLUGINSDIR\saved-shortcut-args.txt\" -Value $$a -NoNewline -Encoding UTF8; break } } }"'
!macroend

!macro customInstall
  IfFileExists "$PLUGINSDIR\saved-shortcut-args.txt" 0 +2
    nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$saved = Get-Content -Path \"$PLUGINSDIR\saved-shortcut-args.txt\" -Raw -Encoding UTF8; if ($$saved) { $$sh = New-Object -ComObject WScript.Shell; foreach ($$p in @(\"$DESKTOP\${PRODUCT_NAME}.lnk\", \"$SMPROGRAMS\${PRODUCT_NAME}.lnk\")) { if (Test-Path $$p) { $$sc = $$sh.CreateShortcut($$p); $$sc.Arguments = $$saved.Trim(); $$sc.Save() } } }"'
!macroend
