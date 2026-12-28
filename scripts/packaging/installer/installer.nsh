!include "nsDialogs.nsh"
!define IH_CHECKER "${__FILEDIR__}\guard.exe"
Var IhAction
Var IhStatus
Var IhTries

!ifdef BUILD_UNINSTALLER
  !define IH_PREFIX "un."
!else
  !define IH_PREFIX ""
!endif

; 不按进程名结束程序。待实际范围与路径确定后统一检查，包括静默和提权流程。
!macro customCheckAppRunning
  ClearErrors
!macroend

; 命令行可能为 "/D=路径"、/D="路径" 或 /D=路径。保留参数内部的空格。
!macro CleanDirectoryParameter
  StrCpy $R5 $R9 1
  StrCmp $R5 '"' 0 +2
    StrCpy $R9 $R9 "" 1
  StrCpy $R5 $R9 1 -1
  StrCmp $R5 '"' 0 +2
    StrCpy $R9 $R9 -1
!macroend

; 静默更新只允许原安装范围及其实际目录，两个范围并存时不能按默认选项猜测。
!macro customInit
  ${If} ${isUpdated}
    !insertmacro GetDParameter $R0
    ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $R2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R0 == ""
    ${OrIf} $R1 == $R2
      SetErrorLevel 1
      Quit
    ${ElseIf} $R0 == $R1
      StrCpy $hasPerMachineInstallation "0"
      StrCpy $hasPerUserInstallation "1"
      !insertmacro setInstallModePerUser
    ${ElseIf} $R0 == $R2
      StrCpy $hasPerMachineInstallation "1"
      StrCpy $hasPerUserInstallation "0"
      !insertmacro setInstallModePerAllUsers
    ${Else}
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro FixedShortcutPaths
  StrCpy $oldShortcutName "${SHORTCUT_NAME}"
  StrCpy $oldMenuDirectory ""
  StrCpy $oldDesktopLink "$DESKTOP\${SHORTCUT_NAME}.lnk"
  StrCpy $oldStartMenuLink "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
  StrCpy $newDesktopLink $oldDesktopLink
  StrCpy $newStartMenuLink $oldStartMenuLink
!macroend

; 保留用户已有或主动删除的快捷方式，仅清理本次创建且未经用户更改的链接。
!macro AddOwnedShortcut CREATE LINK KEY
  ${IfNot} ${FileExists} "${LINK}"
    !insertmacro ${CREATE} $keepShortcuts
    ${If} ${FileExists} "${LINK}"
      ${StdUtils.HashFile} $R0 "SHA2-256" "${LINK}"
      StrLen $R1 $R0
      ${If} $R1 == 64
        WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "${KEY}" "$R0"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro RemoveOwnedShortcut LINK KEY
  ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "${KEY}"
  StrLen $R1 $R0
  StrCpy $R2 "${LINK}"
  System::Call 'kernel32::GetFileAttributesW(w R2)i.R3'
  IntOp $R3 $R3 & 0x400
  ${If} $R1 == 64
  ${AndIf} $R3 == 0
    ${StdUtils.HashFile} $R1 "SHA2-256" "${LINK}"
    ${If} $R0 == $R1
      WinShell::UninstShortcut "${LINK}"
      Delete "${LINK}"
    ${EndIf}
  ${EndIf}
!macroend

!macro customHeader
  LangString IhBusy 1033 "Close the application in this folder, then click Retry. Setup will not close other programs."
  LangString IhBusy 2052 "请关闭此目录中的应用后重试。安装向导不会关闭其他程序。"
  LangString IhFailed 1033 "This operation could not be completed safely. Check the folder, permissions and available disk space."
  LangString IhFailed 2052 "无法安全完成操作。请检查目录、权限与可用磁盘空间。"

  Function ${IH_PREFIX}RunGuard
    InitPluginsDir
    StrCpy $IhStatus 13
    SetDetailsPrint none
    ClearErrors
    File /oname=$PLUGINSDIR\guard.exe "${IH_CHECKER}"
    IfErrors guardDone
    Delete "$PLUGINSDIR\blocked.txt"
    StrCpy $R1 "$INSTDIR"
    System::Call 'kernel32::SetEnvironmentVariableW(w "IH_SETUP_ROOT", w R1)i.R0'
    StrCmp $R0 0 guardDone
    ClearErrors
    ExecWait '"$PLUGINSDIR\guard.exe" $IhAction $installMode "${APP_GUID}"' $IhStatus
    IfErrors 0 +2
      StrCpy $IhStatus 13
    System::Call 'kernel32::SetEnvironmentVariableW(w "IH_SETUP_ROOT", p 0)'
    guardDone:
    SetDetailsPrint both
    ClearErrors
  FunctionEnd

  Function ${IH_PREFIX}RequireDestination
    StrCpy $IhTries 0
    retryGuard:
    Call ${IH_PREFIX}RunGuard
    StrCmp $IhStatus 0 accepted
    ; 自动重启的更新程序可能先于旧进程退出，给原程序留出正常释放文件的时间。
    ${If} $IhStatus == 12
    ${AndIf} $IhAction == "upgrade"
    ${AndIf} $IhTries < 10
      IntOp $IhTries $IhTries + 1
      Sleep 500
      Goto retryGuard
    ${EndIf}
    IfSilent rejected
    StrCmp $IhStatus 12 0 failed
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(IhBusy)" /SD IDCANCEL IDRETRY retryGuard
      Goto rejected
    failed:
      MessageBox MB_OK|MB_ICONSTOP "$(IhFailed)" /SD IDOK
    rejected:
      SetErrorLevel 1
      Quit
    accepted:
  FunctionEnd
!macroend

!macro customPageAfterChangeDir
  LangString IhDirectoryText 1033 "Setup will install InnocenceHarness in the following folder. To install in a different folder, click Browse and select another folder. Click Install to start the installation."
  LangString IhDirectoryText 2052 "InnocenceHarness 将安装到下列文件夹。要更改安装位置，请单击 [浏览(B)...] 选择其他文件夹。单击 [安装(I)] 开始安装。"
  LangString IhTitle 1033 "Choose a different install location"
  LangString IhTitle 2052 "需要修改安装目录"
  LangString IhOccupied 1033 "This folder is not empty."
  LangString IhOccupied 2052 "当前文件夹非空，无法安全安装。"
  LangString IhData 1033 "This location overlaps the application data folder."
  LangString IhData 2052 "当前目录与应用数据目录重叠。"
  LangString IhWhere 1033 "Existing files were found in"
  LangString IhWhere 2052 "检测到已有文件的目录"
  LangString IhDataWhere 1033 "Application data was found in"
  LangString IhDataWhere 2052 "检测到的应用数据目录"
  LangString IhChoose 1033 "To protect your files, go back and choose a new or empty install folder."
  LangString IhChoose 2052 "为避免覆盖已有文件，请返回并选择一个空文件夹或新的安装目录。"
  LangString IhProtect 1033 "To protect conversations and settings, go back and choose a separate location outside the .innocence data folder."
  LangString IhProtect 2052 "为保护会话和设置，请返回并选择与 .innocence 数据目录分开的文件夹。"
  LangString IhStop 1033 "Setup cannot continue here."
  LangString IhStop 2052 "当前目录不能继续安装。"
  LangString IhBack 1033 "Change folder"
  LangString IhBack 2052 "重选目录"
  LangString IhDestination 1033 "Destination folder"
  LangString IhDestination 2052 "目标文件夹"
  LangString IhExtract 1033 "Extract"
  LangString IhExtract 2052 "解压"

  Function DirectoryButtons
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
    GetDlgItem $0 $HWNDPARENT 3
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^BackBtn)"
  FunctionEnd

  Function FocusDirectoryBack
    ${NSD_KillTimer} FocusDirectoryBack
    GetDlgItem $0 $HWNDPARENT 3
    SendMessage $HWNDPARENT ${WM_NEXTDLGCTL} $0 1
  FunctionEnd

  Function InspectDestination
    IfSilent skip
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    StrCpy $IhAction "check"
    Call RunGuard
    StrCmp $IhStatus 0 skip
    StrCmp $IhStatus 12 skip
    StrCpy $3 $INSTDIR
    ${If} $IhStatus == 11
      !insertmacro MUI_HEADER_TEXT "$(IhTitle)" "$(IhData)"
      StrCpy $4 "$(IhDataWhere)"
      StrCpy $5 "$(IhProtect)"
      ClearErrors
      FileOpen $6 "$PLUGINSDIR\blocked.txt" r
      IfErrors +3
        FileReadUTF16LE $6 $3
        FileClose $6
    ${Else}
      !insertmacro MUI_HEADER_TEXT "$(IhTitle)" "$(IhOccupied)"
      StrCpy $4 "$(IhWhere)"
      StrCpy $5 "$(IhChoose)"
    ${EndIf}
    nsDialogs::Create 1018
    Pop $0
    StrCmp $0 error rejected
    ${NSD_CreateLabel} 0u 0u 100% 12u "$4"
    Pop $0
    ${NSD_CreateText} 0u 13u 100% 14u "$3"
    Pop $0
    ${NSD_Edit_SetReadOnly} $0 1
    ${NSD_CreateLabel} 0u 38u 100% 70u "$5$\r$\n$\r$\n$(IhStop)"
    Pop $0
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 0
    GetDlgItem $0 $HWNDPARENT 3
    EnableWindow $0 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(IhBack)"
    ${NSD_CreateTimer} FocusDirectoryBack 40
    nsDialogs::Show
    Return
    rejected:
      SetErrorLevel 1
      Quit
    skip:
      Abort
  FunctionEnd

  Function RejectDestination
    Abort
  FunctionEnd
  Page custom InspectDestination RejectDestination
!macroend

!macro PrepareDestination
  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro setLinkVars
  StrCpy $IhAction "check"
  ${If} ${isUpdated}
    StrCpy $IhAction "upgrade"
  ${EndIf}
  Call RequireDestination
  Var /GLOBAL keepShortcuts
  StrCpy $keepShortcuts "false"
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" KeepShortcuts
  ${If} $0 == "true"
  ${AndIf} ${FileExists} "$appExe"
    StrCpy $keepShortcuts "true"
  ${EndIf}
!macroend

; 先解包至私有目录，再逐项独占写入。不会覆盖用户后来放入的同名文件。
!macro DeployApplication
  DetailPrint "$(IhDestination) $INSTDIR"
  SetOutPath "$PLUGINSDIR\payload"
  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
  File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
  !ifdef COMPRESS
    SetCompress off
  !endif
  File /oname=$PLUGINSDIR\app-64.7z "${APP_64}"
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif
  DetailPrint "$(IhExtract) ${APP_EXECUTABLE_FILENAME}"
  Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
  DetailPrint "$(IhExtract) resources\app.asar"
  DetailPrint "$(IhExtract) resources\plugins\manifest.json"
  StrCpy $IhAction "deploy"
  ${If} ${isUpdated}
    StrCpy $IhAction "update"
  ${EndIf}
  Call RequireDestination
  SetOutPath "$INSTDIR"
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  StrCpy $launchLink "$appExe"
!macroend

!macro customRemoveFiles
  SetOutPath "$TEMP"
  StrCpy $IhAction "remove"
  Call un.RequireDestination
  RMDir "$INSTDIR"
!macroend
