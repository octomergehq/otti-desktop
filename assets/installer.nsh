# What the Windows uninstaller does besides deleting the program and its shortcuts, so that nothing of the app is left that
# does something or takes room. electron-builder includes this file in the installer's script, and its templates call the
# macros named custom... here (app-builder-lib's templates/nsis).
#
# Every update runs the installed version's uninstaller too, and so does a setup that someone opens over an installed
# copy. Both pass --updated: then everything of this stays for the version that comes.

# The app's folder in AppData. It keeps this name (src/main/main.ts).
!define APP_DATA_FOLDER "Otti Desktop"
!define SETTINGS_FILE "settings.json"
# The folder of the app's worker in LocalAppData, with its copy of the projects (src/main/this-computer.ts).
!define WORKER_FOLDER "otti"
# In the app's folder: the folders that the person chose for it instead, and those in WSL, numbered from 0
# (src/main/worker-folder.ts).
!define WORKER_FOLDERS_FILE "worker-folders.ini"
# In the person's home folder: where the app's Octomerge Connect keeps its sign-in and the coding agents that it downloads,
# in a folder for each server (src/main/supervisor.ts).
!define CONNECT_FOLDER ".local\share\otti-desktop\connect"
# Octomerge Connect's usual folder there, where one that somebody starts by hand keeps its own too. The app leaves a note in
# its AppData folder when it starts Octomerge Connect with that one (src/main/wsl-home.ts).
!define USUAL_CONNECT_FOLDER ".otti-connect"
!define USUAL_FOLDER_NOTE "connect-in-usual-folder"

# What electron-builder includes for its own check, which customCheckAppRunning replaces.
!include "getProcessInfo.nsh"
Var pid

# The app quits before anything is deleted, as its own Quit does: what its clients run gets its time to clean up, and the
# server hears of the stop. Ending the program alone, as electron-builder does, leaves the commands of its clients running.
# An app that doesn't quit is ended that way after all, once the person agrees.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ${ifNot} ${isUpdated}
      DetailPrint "$(appClosing)"
      SetDetailsPrint listonly
      # The app also deletes its programs in WSL then: only it knows where they are.
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit --leave-wsl'
      SetDetailsPrint lastused
    ${endIf}
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!ifdef BUILD_UNINSTALLER
  !include LogicLib.nsh
  !include nsDialogs.nsh

  Var deleteSettings
  Var deleteSettingsBox

  # The first page, instead of a welcome. Its title is NSIS's own, in the person's language.
  !macro customUnWelcomePage
    !insertmacro MUI_SET MUI_UNCONFIRMPAGE ""
    UninstPage custom un.settingsPage un.settingsPageLeave

    Function un.settingsPage
      # Installed for everyone who uses the computer, the uninstaller starts itself again as an administrator, and asks then.
      ${if} $hasPerMachineInstallation == "1"
      ${andIf} $hasPerUserInstallation == "0"
      ${andIfNot} ${UAC_IsAdmin}
        Abort
      ${endIf}
      !insertmacro MUI_HEADER_TEXT "$(MUI_UNTEXT_CONFIRM_TITLE)" ""
      nsDialogs::Create 1018
      Pop $0
      ${NSD_CreateCheckbox} 0 0 100% 12u "Also delete my settings"
      Pop $deleteSettingsBox
      ${NSD_SetState} $deleteSettingsBox $deleteSettings
      # The app's worker kept a copy of the projects there, with work in it that may be nowhere else yet.
      StrCpy $R1 ""
      ReadEnvStr $R0 LOCALAPPDATA
      !insertmacro addProjects "$R0\${WORKER_FOLDER}"
      ReadEnvStr $R0 APPDATA
      StrCpy $R2 0
      ${do}
        ReadINIStr $R3 "$R0\${APP_DATA_FOLDER}\${WORKER_FOLDERS_FILE}" "folders" "$R2"
        ${if} $R3 == ""
          ${exitDo}
        ${endIf}
        !insertmacro addProjects "$R3"
        IntOp $R2 $R2 + 1
      ${loop}
      # Those in WSL, in words. A look at them would start the Linux that they are in.
      StrCpy $R2 0
      ${do}
        ReadINIStr $R3 "$R0\${APP_DATA_FOLDER}\${WORKER_FOLDERS_FILE}" "wsl" "$R2"
        ${if} $R3 == ""
          ${exitDo}
        ${endIf}
        !insertmacro addPlace "$R3"
        IntOp $R2 $R2 + 1
      ${loop}
      ${if} $R1 != ""
        ${NSD_CreateLabel} 0 20u 100% 40u "Your projects stay in $R1."
        Pop $0
      ${endIf}
      GetDlgItem $0 $HWNDPARENT 1
      SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^UninstallBtn)"
      nsDialogs::Show
    FunctionEnd

    Function un.settingsPageLeave
      ${NSD_GetState} $deleteSettingsBox $deleteSettings
    FunctionEnd
  !macroend

  # Adds FOLDER to those in $R1, if it holds a copy of the projects.
  !macro addProjects FOLDER
    ${if} ${FileExists} "${FOLDER}\personal\*.*"
      !insertmacro addPlace "${FOLDER}"
    ${endIf}
  !macroend

  !macro addPlace PLACE
    ${if} $R1 != ""
      StrCpy $R1 "$R1 and "
    ${endIf}
    StrCpy $R1 "$R1${PLACE}"
  !macroend

  !macro customUnInstall
    ${ifNot} ${isUpdated}
      # The person's own, also when the app was installed for everyone who uses the computer.
      SetShellVarContext current
      !insertmacro endClients
      !insertmacro unregister
      ${if} ${FileExists} "$APPDATA\${APP_DATA_FOLDER}\${USUAL_FOLDER_NOTE}"
        !insertmacro deleteAgents "$PROFILE\${USUAL_CONNECT_FOLDER}"
      ${endIf}
      # Without the page (/S), the settings go only when that is asked for.
      ${if} ${isDeleteAppData}
        StrCpy $deleteSettings ${BST_CHECKED}
      ${endIf}
      ${if} $deleteSettings != ${BST_CHECKED}
        Delete "$APPDATA\${APP_DATA_FOLDER}.${SETTINGS_FILE}"
        !insertmacro moveSettings "$APPDATA\${APP_DATA_FOLDER}\${SETTINGS_FILE}" "$APPDATA\${APP_DATA_FOLDER}.${SETTINGS_FILE}"
      ${endIf}
      !insertmacro deleteFolder "$APPDATA\${APP_DATA_FOLDER}"
      ${if} $deleteSettings != ${BST_CHECKED}
      ${andIf} ${FileExists} "$APPDATA\${APP_DATA_FOLDER}.${SETTINGS_FILE}"
        CreateDirectory "$APPDATA\${APP_DATA_FOLDER}"
        !insertmacro moveSettings "$APPDATA\${APP_DATA_FOLDER}.${SETTINGS_FILE}" "$APPDATA\${APP_DATA_FOLDER}\${SETTINGS_FILE}"
      ${endIf}
      # The coding agents, about 1 GB for each server. The sign-in beside them stays, as the app's own does.
      FindFirst $R4 $R5 "$PROFILE\${CONNECT_FOLDER}\*.*"
      ${doUntil} $R5 == ""
        ${if} $R5 != "."
        ${andIf} $R5 != ".."
          !insertmacro deleteFolder "$PROFILE\${CONNECT_FOLDER}\$R5\agents"
        ${endIf}
        FindNext $R4 $R5
      ${loop}
      FindClose $R4
      # The updater's folder, where the installer keeps a copy of itself.
      !searchparse "${APP_INSTALLER_STORE_FILE}" "" UPDATER_FOLDER "\installer.exe"
      !insertmacro deleteFolder "$LOCALAPPDATA\${UPDATER_FOLDER}"
      ${if} $installMode == "all"
        # The installer's shortcut is in everyone's Start menu then, and Electron made another in the person's own, which its
        # notifications need.
        ${if} $perUserInstallationFolder == ""
          WinShell::UninstShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
          Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
        ${endIf}
        SetShellVarContext all
      ${endIf}
    ${endIf}
  !macroend

  # What an app that ended without quitting (a crash) left at work: its worker's and its remote's programs, which Bun and
  # Node.js run from the app's folder or from theirs. They would go on for up to half an hour, and keep their files from
  # being deleted.
  !macro endClients
    ${if} $IsPowerShellAvailable == 0
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$f = @(gc ($$env:APPDATA + '\${APP_DATA_FOLDER}\${WORKER_FOLDERS_FILE}') -Encoding Unicode -ea 0 | ? { $$_ -match '^\d+=' } | % { ($$_ -replace '^\d+=') + '\' }); Get-CimInstance Win32_Process | ? { $$c = $$_.CommandLine; $$_.Name -in 'bun.exe', 'node.exe' -and $$c -and ($$f + (($$env:APPDATA + '\${APP_DATA_FOLDER}\'), ($$env:LOCALAPPDATA + '\${WORKER_FOLDER}\'), ($$env:USERPROFILE + '\.local\share\otti-desktop\worker\')) | ? { $$c.IndexOf($$_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) } | % { Stop-Process -Id $$_.ProcessId -Force }"`
      Pop $0
    ${endIf}
  !macroend

  # What the app registers with Windows for the person. Another copy of the app may have registered itself since: only what
  # names a program in this folder goes.
  !macro unregister
    # The links, otti-desktop://...
    ReadRegStr $R1 HKCU "Software\Classes\otti-desktop\shell\open\command" ""
    !insertmacro startOf $R2 "$R1" 1
    ${if} $R2 == "$INSTDIR\"
      DeleteRegKey HKCU "Software\Classes\otti-desktop"
    ${endIf}

    # The start at login, and whether someone switched it off in Windows' own settings.
    ReadRegStr $R1 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    !insertmacro startOf $R2 "$R1" 1
    ${if} $R2 == "$INSTDIR\"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
      StrCpy $R1 ""
    ${endIf}
    ${if} $R1 == ""
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    ${endIf}

    # The class IDs by which its notifications start it: a new one for each install.
    StrCpy $R3 0
    ${do}
      EnumRegKey $R4 HKCU "Software\Classes\CLSID" $R3
      ${if} $R4 == ""
        ${exitDo}
      ${endIf}
      ReadRegStr $R1 HKCU "Software\Classes\CLSID\$R4\LocalServer32" ""
      !insertmacro startOf $R2 "$R1" 0
      ${if} $R2 == "$INSTDIR\"
        # The next one takes its number.
        DeleteRegKey HKCU "Software\Classes\CLSID\$R4"
      ${else}
        IntOp $R3 $R3 + 1
      ${endIf}
    ${loop}
  !macroend

  # Puts into OUT as many characters of TEXT, from FROM on, as "$INSTDIR\" has.
  !macro startOf OUT TEXT FROM
    StrLen ${OUT} "$INSTDIR\"
    StrCpy ${OUT} "${TEXT}" ${OUT} ${FROM}
  !macroend

  # Moves the settings out of the folder that goes, and back. The app has only just written them, and a virus scanner may
  # hold such a file for a moment, so it is tried for a few seconds.
  !macro moveSettings FROM TO
    ${for} $R3 1 20
      ClearErrors
      Rename "${FROM}" "${TO}"
      ${ifNot} ${Errors}
      ${orIfNot} ${FileExists} "${FROM}"
        ${exitFor}
      ${endIf}
      Sleep 250
    ${next}
  !macroend

  # Deletes the coding agents in Octomerge Connect's FOLDER, unless one runs with it: it holds the file beside its lock open
  # for itself alone. A virus scanner may hold that for a moment, so it is tried for a second.
  !macro deleteAgents FOLDER
    ${for} $R3 1 5
      StrCpy $R1 "free"
      ${if} ${FileExists} "${FOLDER}\connect.lock.open"
        ClearErrors
        FileOpen $R2 "${FOLDER}\connect.lock.open" r
        ${if} ${Errors}
          StrCpy $R1 "held"
          Sleep 200
        ${else}
          FileClose $R2
        ${endIf}
      ${endIf}
      ${if} $R1 == "free"
        ${exitFor}
      ${endIf}
    ${next}
    ${if} $R1 == "free"
      !insertmacro deleteFolder "${FOLDER}\agents"
    ${endIf}
  !macroend

  # Deletes a folder with cmd's rd. The packages in it have longer paths than NSIS's own RMDir can delete (\\?\ lifts that
  # limit), and rd doesn't follow a link to another folder. A program that has only just ended may hold its files for a
  # moment, so it is tried for a few seconds.
  !macro deleteFolder FOLDER
    DetailPrint "$(^RemoveFolder)${FOLDER}"
    StrCpy $R1 "\\?\${FOLDER}"
    StrCpy $R2 "${FOLDER}" 2
    ${if} $R2 == "\\"
      # On a network share.
      StrCpy $R1 "${FOLDER}" "" 2
      StrCpy $R1 "\\?\UNC\$R1"
    ${endIf}
    ${for} $R3 1 20
      ${ifNot} ${FileExists} "${FOLDER}"
        ${exitFor}
      ${endIf}
      nsExec::Exec '"$SYSDIR\cmd.exe" /d /c rd /s /q "$R1"'
      Pop $R2
      ${if} ${FileExists} "${FOLDER}"
        Sleep 250
      ${endIf}
    ${next}
  !macroend
!endif
