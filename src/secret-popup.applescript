on run arguments
    set secretName to item 1 of arguments
    set serviceOrigin to item 2 of arguments
    set promptTitle to "Save to aSecret"
    set promptText to "Paste the value for " & secretName & "."
    if (count of arguments) is 4 then
        set promptTitle to "aSecret request"
        set promptText to (item 3 of arguments) & " needs " & secretName & "." & return & return & "Purpose: " & (item 4 of arguments)
    end if
    set promptText to promptText & return & return & "aSecret will encrypt it on this Mac and save it to " & serviceOrigin & "."
    activate
    try
        set entry to display dialog promptText with title promptTitle default answer "" with hidden answer buttons {"Cancel", "Save"} default button "Save" cancel button "Cancel"
    on error number -128
        return "cancel"
    end try
    return "save:" & text returned of entry
end run
