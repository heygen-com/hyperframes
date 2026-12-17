# gcloud must descend through each parent before it can include a nested file.
{ sub(/\r$/, "") }
/^#/ || /^[[:space:]]*$/ { next }
!started && $0 == "*" { started = 1; print "**"; next }
!started || !/^![a-zA-Z0-9_@.-]+(\/[a-zA-Z0-9_@.-]+)*\/?$/ || /(^!|\/)\.\.?($|\/)/ {
  print "Invalid image allowlist entry at line " NR > "/dev/stderr"
  exit 1
}
{
  n = split(substr($0, 2), parts, "/")
  parent = ""
  for (i = 1; i < n; i++) {
    parent = parent parts[i] "/"
    if (!seen[parent]++) print "!" parent
  }
  print $0 ($0 ~ /\/$/ ? "**" : "")
  entries++
}
END { if (!entries) exit 1 }
