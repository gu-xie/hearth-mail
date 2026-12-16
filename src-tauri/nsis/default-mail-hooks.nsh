; Per-user Windows Default Programs registration for Hearth Mail (HKCU only).
; Registers Hearth Mail as an eligible mailto: handler in Windows Settings -> Default apps
; without ever modifying HKCU\Software\Classes\mailto or any HKLM registry key.

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\RegisteredApplications" "Hearth Mail" "Software\Hearth Mail\Capabilities"
  WriteRegStr HKCU "Software\Hearth Mail\Capabilities" "ApplicationName" "Hearth Mail"
  WriteRegStr HKCU "Software\Hearth Mail\Capabilities" "ApplicationDescription" "Hearth Mail desktop email client"
  WriteRegStr HKCU "Software\Hearth Mail\Capabilities\URLAssociations" "mailto" "HearthMail.mailto"
  WriteRegStr HKCU "Software\Classes\HearthMail.mailto" "" "Hearth Mail URL"
  WriteRegStr HKCU "Software\Classes\HearthMail.mailto" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\HearthMail.mailto\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKCU "Software\Classes\HearthMail.mailto\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  ; Per-user notification deep-link protocol so headless background-helper toasts can open Hearth Mail.
  WriteRegStr HKCU "Software\Classes\hearth-notification" "" "Hearth Mail Notification URL"
  WriteRegStr HKCU "Software\Classes\hearth-notification" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\hearth-notification\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKCU "Software\Classes\hearth-notification\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\RegisteredApplications" "Hearth Mail"
  DeleteRegKey HKCU "Software\Hearth Mail\Capabilities"
  DeleteRegKey /ifempty HKCU "Software\Hearth Mail"
  DeleteRegKey HKCU "Software\Classes\HearthMail.mailto"
  DeleteRegKey HKCU "Software\Classes\hearth-notification"
  nsExec::ExecToLog 'schtasks.exe /Delete /TN "Hearth Mail scheduled send" /F'
  Pop $0
!macroend
