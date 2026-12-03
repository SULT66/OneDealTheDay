Option Explicit

Const TaskName = "ODD Live Button Control"
Const SchemeKey = "HKCU\Software\Classes\onedailydrop-diana\"
Const Title = "OneDailyDrop | Connect Diana"
Const TaskQueued = 2
Const TaskRunning = 4

Dim shell, files, scheduler, root, task, instance, installDir, launcher, command, quote
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")

' Only the fixed task named here is ever started. The URL is not passed to
' this script or to Task Scheduler. Stream commands still come from the site.
On Error Resume Next
Set scheduler = CreateObject("Schedule.Service")
CheckError "Cannot open Windows Task Scheduler."
scheduler.Connect
CheckError "Cannot connect to Windows Task Scheduler."
Set root = scheduler.GetFolder("\")
CheckError "Cannot open the Task Scheduler root folder."
Set task = root.GetTask(TaskName)
CheckError "Task 'ODD Live Button Control' is missing or inaccessible. Run the controller setup on Diana first."
If Not task.Enabled Or Not task.Definition.Settings.AllowDemandStart Then
  MsgBox "Enable 'ODD Live Button Control' and allow it to run on demand in Windows Task Scheduler.", vbExclamation, Title
  WScript.Quit 1
End If

installDir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\OneDailyDrop-Diana"
launcher = installDir & "\Connect-Diana.vbs"

' The installed copy only runs the existing task. The downloaded copy
' registers that installed copy when opened from Downloads.
If LCase(WScript.ScriptFullName) = LCase(launcher) Then
  If task.State <> TaskRunning And task.State <> TaskQueued Then
    Set instance = task.Run(Nothing)
    CheckError "Cannot start the Diana controller. Check that the task is allowed to run on demand."
  End If
  WScript.Quit 0
End If

If Not files.FolderExists(installDir) Then files.CreateFolder installDir
CheckError "Cannot create the launcher folder."
files.CopyFile WScript.ScriptFullName, launcher, True
CheckError "Cannot install the launcher."
quote = Chr(34)
command = quote & shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\wscript.exe" & quote & " " & quote & launcher & quote
shell.RegWrite SchemeKey, "URL:OneDailyDrop Diana Connector", "REG_SZ"
CheckError "Cannot register the Diana connector."
shell.RegWrite SchemeKey & "URL Protocol", "", "REG_SZ"
CheckError "Cannot register the Diana connector."
shell.RegWrite SchemeKey & "shell\open\command\", command, "REG_SZ"
CheckError "Cannot register the Diana launch command."

MsgBox "Diana is set up. Return to ODD Live TV on this computer and click Connect Diana.", vbInformation, Title

Sub CheckError(message)
  If Err.Number <> 0 Then
    MsgBox message, vbExclamation, Title
    WScript.Quit 1
  End If
End Sub
