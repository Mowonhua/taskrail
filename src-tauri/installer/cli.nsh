; 先移开仍在运行的映像，保留现有 MCP 和独立服务端进程。
!macro TaskrailReleaseTool name
  ${If} ${FileExists} "$INSTDIR\${name}"
    GetTempFileName $R8 "$INSTDIR"
    Delete "$R8"
    ClearErrors
    Rename "$INSTDIR\${name}" "$R8"
    ${IfNot} ${Errors}
      Delete "$R8"
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro TaskrailReleaseTool "taskrail-agent.exe"
  !insertmacro TaskrailReleaseTool "taskrail-server.exe"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ClearErrors
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --install-cli' $R8
  ${If} ${Errors}
  ${OrIf} $R8 != 0
    SetErrorLevel 1
    Abort "Taskrail CLI installation failed."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cli' $R8
    ${If} ${Errors}
    ${OrIf} $R8 != 0
      SetErrorLevel 1
      Abort "Taskrail CLI removal failed."
    ${EndIf}
  ${EndIf}
  !insertmacro TaskrailReleaseTool "taskrail-agent.exe"
  !insertmacro TaskrailReleaseTool "taskrail-server.exe"
!macroend
