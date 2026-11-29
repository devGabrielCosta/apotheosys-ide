# Lê, grava e apaga uma credencial genérica do Gerenciador de Credenciais do Windows.
# Usado para guardar e trocar o login do Google do Antigravity (alvo "gemini:antigravity") entre as
# contas que o usuário cadastrou no Apotheosys. O segredo nunca vai na linha de comando: a gravação
# lê do stdin e a leitura escreve no stdout, em JSON com o blob em base64.
param(
  [Parameter(Mandatory = $true)][ValidateSet('read', 'write', 'delete')][string]$Op,
  [Parameter(Mandatory = $true)][string]$Target
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ApoCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
}
'@
$GENERIC = 1
switch ($Op) {
  'read' {
    $p = [IntPtr]::Zero
    if (-not [ApoCred]::CredReadW($Target, $GENERIC, 0, [ref]$p)) { '{"found":false}'; exit 0 }
    try {
      $c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][ApoCred+CREDENTIAL])
      $bytes = New-Object byte[] $c.CredentialBlobSize
      if ($c.CredentialBlobSize -gt 0) { [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $c.CredentialBlobSize) }
      [pscustomobject]@{ found = $true; user = $c.UserName; persist = $c.Persist; blob = [Convert]::ToBase64String($bytes) } | ConvertTo-Json -Compress
    } finally { [ApoCred]::CredFree($p) }
  }
  'write' {
    $in = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $bytes = [Convert]::FromBase64String($in.blob)
    $h = [Runtime.InteropServices.GCHandle]::Alloc($bytes, 'Pinned')
    try {
      $c = New-Object ApoCred+CREDENTIAL
      $c.Type = $GENERIC; $c.TargetName = $Target; $c.UserName = $in.user
      $c.CredentialBlobSize = $bytes.Length; $c.CredentialBlob = $h.AddrOfPinnedObject()
      $c.Persist = if ($in.persist) { [int]$in.persist } else { 2 }
      if (-not [ApoCred]::CredWriteW([ref]$c, 0)) { throw "CredWrite falhou ($([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
      '{"ok":true}'
    } finally { $h.Free() }
  }
  'delete' {
    [void][ApoCred]::CredDeleteW($Target, $GENERIC, 0)
    '{"ok":true}'
  }
}
