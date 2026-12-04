' TraeWorkbench service: start silently (no console window).
' Path resolved from this script's location.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
cmdExe = sh.ExpandEnvironmentStrings("%COMSPEC%")
sh.Run """" & cmdExe & """ /c """ & here & "\start-workbench.cmd""", 0, False
