; daxe：完成页的“创建桌面快捷方式”勾选项由 MUI_FINISHPAGE_SHOWREADME 触发。
!ifndef BUILD_UNINSTALLER
  !include "nsDialogs.nsh"
  !include "WinMessages.nsh"
  !ifndef PBM_SETRANGE32
    !define PBM_SETRANGE32 0x0406
  !endif
  !ifndef PBM_SETPOS
    !define PBM_SETPOS 0x0402
  !endif
  Var DaxeTotalLabel
  Var DaxeTotalProgress
  Var DaxeLastTotalPct
  !include "${BUILD_RESOURCES_DIR}\upgrade.nsh"

  ; INSTALL_REGISTRY_KEY is defined by electron-builder after this file is included.
  !macro customHeader
    Function daxeCreateShortcut
      !insertmacro DaxeWriteShortcut "$DESKTOP\daxe.lnk"
    FunctionEnd
  !macroend

  Function DaxeSetTotalProgress
    Exch $R0
    ${If} $R0 < 0
      StrCpy $R0 0
    ${ElseIf} $R0 > 100
      StrCpy $R0 100
    ${EndIf}
    ${If} $DaxeLastTotalPct == ""
      StrCpy $DaxeLastTotalPct 0
    ${EndIf}
    ${If} $R0 > $DaxeLastTotalPct
      StrCpy $DaxeLastTotalPct $R0
      ${If} $DaxeTotalProgress != ""
        SendMessage $DaxeTotalProgress ${PBM_SETPOS} $DaxeLastTotalPct 0
      ${EndIf}
      ${If} $DaxeTotalLabel != ""
        SendMessage $DaxeTotalLabel ${WM_SETTEXT} 0 "STR:总体安装进度：$DaxeLastTotalPct%"
      ${EndIf}
    ${EndIf}
    Pop $R0
  FunctionEnd

  Function DaxeInstFilesShow
    StrCpy $DaxeLastTotalPct 0
    FindWindow $0 "#32770" "" $HWNDPARENT
    ${If} $0 == 0
      Return
    ${EndIf}
    GetDlgItem $1 $0 1004
    ${If} $1 == 0
      Return
    ${EndIf}

    System::Alloc 16
    Pop $2
    System::Call "user32::GetWindowRect(p r1, p r2)"
    System::Call "user32::MapWindowPoints(p 0, p r0, p r2, i 2)"
    System::Call "*$2(i .r3, i .r4, i .r5, i .r6)"
    System::Free $2
    IntOp $5 $5 - $3
    IntOp $6 $6 - $4

    ; Hide the native 1004 bar (which Nsis7z and NSIS fight over) and place one monotonic bar in its exact slot.
    ShowWindow $1 0

    IntOp $R2 $4 - 18
    ${If} $R2 < 0
      StrCpy $R2 0
    ${EndIf}

    System::Call 'user32::CreateWindowEx(i 0, t "STATIC", t "总体安装进度：0%", i 0x50000000, i r3, i R2, i r5, i 16, p r0, p 0, p 0, p 0) p .r7'
    StrCpy $DaxeTotalLabel $7
    GetDlgItem $8 $0 1006
    ${If} $8 != 0
      SendMessage $8 ${WM_GETFONT} 0 0 $9
      ${If} $9 != 0
        SendMessage $DaxeTotalLabel ${WM_SETFONT} $9 1
      ${EndIf}
    ${EndIf}

    System::Call 'user32::CreateWindowEx(i 0, t "msctls_progress32", t "", i 0x50000001, i r3, i r4, i r5, i r6, p r0, p 0, p 0, p 0) p .r7'
    StrCpy $DaxeTotalProgress $7
    ${If} $DaxeTotalProgress != 0
      SendMessage $DaxeTotalProgress ${PBM_SETRANGE32} 0 100
    ${EndIf}

    Push 5
    Call DaxeSetTotalProgress
  FunctionEnd

  Function daxeExtractCallback
    Pop $R6
    Pop $R7
    ${If} $R6 == ""
    ${OrIf} $R7 == ""
      Return
    ${EndIf}
    ; Handle either stack order by taking smaller as completed and larger as total.
    System::Int64Op $R6 > $R7
    Pop $R8
    ${If} $R8 == 1
      StrCpy $R8 $R6
      StrCpy $R6 $R7
      StrCpy $R7 $R8
    ${EndIf}
    System::Int64Op $R7 > 0
    Pop $R8
    ${If} $R8 == 1
      System::Int64Op $R6 * 65
      Pop $R8
      System::Int64Op $R8 / $R7
      Pop $R8
      IntOp $R8 $R8 + 20
      Push $R8
      Call DaxeSetTotalProgress
    ${EndIf}
  FunctionEnd

  Function DaxeInstFilesLeave
    Push 100
    Call DaxeSetTotalProgress
  FunctionEnd
!endif

!macro customInstall
  !ifndef BUILD_UNINSTALLER
    !insertmacro DaxeRefreshShortcut
    Push 95
    Call DaxeSetTotalProgress
    ; 手动交互式安装会覆盖 installer.exe 但不刷新 current.blockmap；
    ; 清理旧 blockmap 可防止下次应用内更新拼包 SHA-512 失配而回退全量下载。
    ${Unless} ${Silent}
      Delete "$LOCALAPPDATA\@daexdesktop-updater\current.blockmap"
    ${EndUnless}
  !endif
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    Delete "$DESKTOP\daxe.lnk"
  ${EndIf}
!macroend

; Remove Daxe-owned files listed at build time and retain user files.
; Never fall back to recursive deletion when the manifest is missing.
!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrTrimNewLines}
  ${UnStrStr}
!endif
!macro customRemoveFiles
  ; Leave the installation directory and resolve manifest paths against it.
  SetOutPath $TEMP
  GetFullPathName $R3 "$INSTDIR"
  StrCpy $R3 "$R3\"
  StrLen $R4 $R3
  ClearErrors
  FileOpen $R7 "$INSTDIR\daxe.install-manifest" r
  IfErrors daxe_remove_without_manifest

  daxe_remove_manifest_loop:
    ClearErrors
    FileRead $R7 $R0
    IfErrors daxe_remove_manifest_done
    ${UnStrTrimNewLines} $R0 $R0
    StrCpy $R1 $R0 2
    StrCpy $R2 $R0 "" 2
    ${If} $R2 == ""
      Goto daxe_remove_manifest_loop
    ${EndIf}
    ${UnStrStr} $R6 $R2 "*"
    ${If} $R6 != ""
      Goto daxe_remove_manifest_loop
    ${EndIf}
    ${UnStrStr} $R6 $R2 "?"
    ${If} $R6 != ""
      Goto daxe_remove_manifest_loop
    ${EndIf}
    ClearErrors
    GetFullPathName $R5 "$R3$R2"
    IfErrors daxe_remove_manifest_loop
    StrCpy $R6 $R5 $R4
    ${If} $R6 != $R3
      Goto daxe_remove_manifest_loop
    ${EndIf}
    ${If} $R1 == "F:"
      Delete "$R5"
    ${ElseIf} $R1 == "D:"
      RMDir "$R5"
    ${EndIf}
    Goto daxe_remove_manifest_loop

  daxe_remove_manifest_done:
    FileClose $R7
    Delete "$INSTDIR\daxe.install-manifest"
    Delete /REBOOTOK "$INSTDIR\${UNINSTALL_FILENAME}"
    RMDir "$INSTDIR"
    Goto daxe_remove_finished

  daxe_remove_without_manifest:
    ; Older installers did not write a manifest.
    Delete /REBOOTOK "$INSTDIR\${UNINSTALL_FILENAME}"

  daxe_remove_finished:
!macroend
