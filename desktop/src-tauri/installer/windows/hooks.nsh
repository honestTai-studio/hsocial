; hsocial Windows NSIS MUI2 visual styling & bilingual welcome/finish copy hooks.
; Included by Tauri's installer.nsi right after `!define TAURIDIR "..."`.
; Note: `${PRODUCTNAME}` and `${VERSION}` are defined AFTER this file is included,
; so all localized strings are referenced via `$(...)` LangString keys defined in
; installer/windows/languages/SimpChinese.nsh and English.nsh.

; Place the 150x57 header bitmap flush-right on a clean white bar.
!ifndef MUI_HEADERIMAGE_RIGHT
  !define MUI_HEADERIMAGE_RIGHT
!endif

; Pure white page background & transparent header typography.
!ifndef MUI_BGCOLOR
  !define MUI_BGCOLOR "FFFFFF"
!endif
!ifndef MUI_HEADER_TRANSPARENT_TEXT
  !define MUI_HEADER_TRANSPARENT_TEXT
!endif

; Give bilingual titles room to breathe without clipping on High-DPI Windows 11.
!ifndef MUI_WELCOMEPAGE_TITLE_3LINES
  !define MUI_WELCOMEPAGE_TITLE_3LINES
!endif
!ifndef MUI_FINISHPAGE_TITLE_3LINES
  !define MUI_FINISHPAGE_TITLE_3LINES
!endif

; Apply the same obsidian sidebar bitmap to uninstaller welcome/finish if enabled.
!ifndef MUI_UNWELCOMEFINISHPAGE_BITMAP
  !define MUI_UNWELCOMEFINISHPAGE_BITMAP "${TAURIDIR}\installer\windows\nsis-sidebar.bmp"
!endif

; Custom localized Welcome & Finish copy (resolved from SimpChinese.nsh / English.nsh).
!ifndef MUI_WELCOMEPAGE_TITLE
  !define MUI_WELCOMEPAGE_TITLE "$(hsocialWelcomeTitle)"
!endif
!ifndef MUI_WELCOMEPAGE_TEXT
  !define MUI_WELCOMEPAGE_TEXT "$(hsocialWelcomeText)"
!endif

!macro NSIS_HOOK_PREFINISHPAGE
  !ifdef MUI_FINISHPAGE_TITLE
    !undef MUI_FINISHPAGE_TITLE
  !endif
  !define MUI_FINISHPAGE_TITLE "$(hsocialFinishTitle)"
  !ifdef MUI_FINISHPAGE_TEXT
    !undef MUI_FINISHPAGE_TEXT
  !endif
  !define MUI_FINISHPAGE_TEXT "$(hsocialFinishText)"
  !ifdef MUI_FINISHPAGE_RUN_TEXT
    !undef MUI_FINISHPAGE_RUN_TEXT
  !endif
  !define MUI_FINISHPAGE_RUN_TEXT "$(hsocialFinishRun)"
!macroend
