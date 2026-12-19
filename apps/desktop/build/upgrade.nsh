Var DaxeInPlace
Var DaxeStage
Var DaxeInstallHandle
Var DaxeDesktopChoice

!macro DaxePrepareUpgrade
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $DaxeDesktopChoice SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" DaxeDesktopShortcut
  ${If} $0 != ""
    GetFullPathName $0 "$0"
    GetFullPathName $1 "$INSTDIR"
    ${If} $0 == $1
      StrCpy $DaxeInPlace "1"
      ${If} ${Silent}
      ${AndIf} ${FileExists} "$INSTDIR\daxe-local-memory.disabled"
        StrCpy $DaxeMemoryChoice "0"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro DaxeStageAndInstall ARCHIVE
  !ifdef ZIP_COMPRESSION
    !error "Daxe requires an embedded 7z archive"
  !endif
  StrCpy $1 ""
  ; Keep the existing executable and resources available during extraction.
  ; CREATE_NEW + FILE_FLAG_DELETE_ON_CLOSE also serializes competing installs.
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\.daxe-installing", i 0x40000000, i 7, p 0, i 1, i 0x04000100, p 0) p .r0'
  StrCpy $DaxeInstallHandle $0
  StrCmp $DaxeInstallHandle -1 daxe_install_failed
  ClearErrors
  GetTempFileName $DaxeStage "$INSTDIR"
  IfErrors daxe_install_failed
  Delete "$DaxeStage"
  CreateDirectory "$DaxeStage\new"
  SetOutPath "$DaxeStage\new"
  IfErrors daxe_install_failed
  Push 20
  Call DaxeSetTotalProgress
  GetFunctionAddress $R8 daxeExtractCallback
  ClearErrors
  Nsis7z::ExtractWithCallback "${ARCHIVE}" $R8
  IfErrors daxe_extract_failed
  SetOutPath "$INSTDIR"
  Push 85
  Call DaxeSetTotalProgress
  File "/oname=$PLUGINSDIR\daxe-upgrade.ps1" "${BUILD_RESOURCES_DIR}\upgrade.ps1"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\daxe-upgrade.ps1" "$DaxeStage"'
  Pop $0
  Pop $1
  DetailPrint "$1"
  ; Only remove the scratch directory after commit or confirmed rollback.
  StrCmp $0 "0" daxe_install_done
  StrCmp $0 "10" daxe_extract_failed daxe_install_failed

  daxe_extract_failed:
    SetOutPath "$INSTDIR"
    RMDir /r "$DaxeStage"
  daxe_install_failed:
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONSTOP "Daxe 更新未完成。请关闭 Daxe，检查磁盘空间和目录写入权限后重试。$\r$\n$1" /SD IDOK
    Abort
  daxe_install_done:
    System::Call 'kernel32::CloseHandle(p $DaxeInstallHandle)'
    RMDir /r "$DaxeStage"
    ClearErrors
!macroend

!macro DaxeWriteShortcut PATH
  SetOutPath "$INSTDIR"
  ClearErrors
  CreateShortCut "${PATH}" "$INSTDIR\daxe.exe" "" "$INSTDIR\daxe.exe" 0
  ${Unless} ${Errors}
    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" DaxeDesktopShortcut "1"
    System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, p 0, p 0)'
  ${EndUnless}
!macroend

!macro DaxeRefreshShortcut
  ; The finish checkbox callback changes 0 to 1. For legacy silent upgrades
  ; with no saved preference, restore the shortcut removed by the old uninstaller.
  ${IfNot} ${Silent}
  ${OrIf} ${isNoDesktopShortcut}
    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" DaxeDesktopShortcut "0"
  ${ElseIf} $DaxeInPlace == "1"
    ${If} ${FileExists} "$DESKTOP\daxe.lnk"
    ${OrIf} $DaxeDesktopChoice != "0"
      Call daxeCreateShortcut
    ${EndIf}
  ${EndIf}
!macroend
