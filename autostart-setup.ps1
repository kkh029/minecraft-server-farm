<#
  마인크래프트 서버 팜 - 부팅할 때 포털 자동 실행 (관리자 PowerShell에서 실행)

  로그인하지 않아도 부팅 30초 뒤에 포털을 켜는 예약 작업을 만듭니다. 포털과 그 아래에서 도는 마인크래프트 서버는
  인터넷에서 오는 접속을 받으므로, SYSTEM이나 내 계정이 아니라 이 스크립트가 만드는 전용 일반 계정(기본 mcfarm)으로
  실행합니다. 서버가 뚫려도 그 계정의 권한까지만 넘어갑니다.

  하는 일
    1. 전용 로컬 계정을 만듭니다. 일반 사용자이고 로그인 화면에 보이지 않습니다. 비밀번호는 실행할 때마다 무작위로
       새로 만들어 예약 작업에만 등록하고(Windows가 보호해서 보관) 화면이나 파일에는 남기지 않습니다.
       "일괄 작업으로 로그온" 권한만 줍니다 (예약 작업 실행에 필요).
    2. node.exe를 %ProgramFiles%\MinecraftServerFarm 으로 복사합니다. 전용 계정은 내 사용자 폴더 안의 Node(nvm 등)를
       읽을 수 없고, 관리자만 바꿀 수 있는 곳에 있어야 하기 때문입니다. Node를 업데이트했다면 이 스크립트를 다시 실행하세요.
    3. 폴더 권한: data 폴더는 전용 계정이 수정할 수 있게, 프로젝트의 나머지(코드)는 쓰지 못하게 합니다.
    4. firewall-setup.ps1을 실행해 방화벽 규칙을 새 node.exe 경로에 맞춥니다.
    5. 예약 작업을 등록하고(같은 이름의 예전 작업은 교체) 바로 시작해 포털이 뜨는지 확인합니다.

  등록:  .\autostart-setup.ps1
  해제:  .\autostart-setup.ps1 -Remove     (작업, 계정, 권한 항목, 복사한 node.exe를 지웁니다. data 폴더는 그대로 둡니다)

  -Root        포털 폴더 (기본: 이 스크립트가 있는 폴더)
  -TrustProxy  HTTPS 프록시(nginx) 주소. 기본은 환경 변수 TRUST_PROXY 값. 예약 작업 안에 직접 넣습니다.
  -DenyWrite   전용 계정이 쓰지 못하게 할 폴더를 더 지정합니다 (예: 'D:\'). 하위 전체에 적용되므로 큰 폴더는 오래 걸립니다.
               지정한 폴더는 기억해 두므로, 다시 실행하거나 해제할 때는 또 적지 않아도 됩니다.
  -NodeSource  복사할 node.exe (기본: PATH의 node)
  -Port        포털 포트 (시작 확인에만 씁니다. 기본 8080)
#>
param(
  [string]$Root = $PSScriptRoot,
  [string]$Account = 'mcfarm',
  [string]$TrustProxy = $env:TRUST_PROXY,
  [string[]]$DenyWrite = @(),
  [string]$NodeSource,
  [int]$Port = 8080,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$TaskName = 'MinecraftServerFarm'
$NodeDir = Join-Path $env:ProgramFiles 'MinecraftServerFarm'
$Node = Join-Path $NodeDir 'node.exe'
$HideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
# What the account must not do anywhere in the project except data\: create, change or delete files, or change
# their permissions or owner (some game launchers give every user full control of the game's folder, and with that
# the account could otherwise take this entry out again).
# Listed one by one because the generic "write" right also contains SYNCHRONIZE, and denying that breaks reading.
$WriteRights = '(WD,AD,WEA,WA,DC,DE,WDAC,WO)'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host '관리자 권한이 필요합니다. PowerShell을 "관리자 권한으로 실행"한 뒤 다시 실행하세요.' -ForegroundColor Yellow
  exit 1
}

$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
$DataDir = Join-Path $Root 'data'
if ($Account -notmatch '^[A-Za-z0-9_-]{1,20}$') { throw "계정 이름은 영문, 숫자, _, - 로 20자 이하여야 합니다: $Account" }
if ($TrustProxy -and $TrustProxy -notmatch '^[0-9A-Fa-f:.,/ ]+$') { throw "TrustProxy 값이 올바르지 않습니다: $TrustProxy" }

# "Log on as a batch job" has no cmdlet, and Windows Home has no policy editor; this is the API both would use.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class McfLsa
{
    [StructLayout(LayoutKind.Sequential)]
    struct LSA_OBJECT_ATTRIBUTES
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public int Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct LSA_UNICODE_STRING
    {
        public ushort Length;
        public ushort MaximumLength;
        [MarshalAs(UnmanagedType.LPWStr)] public string Buffer;
    }

    [DllImport("advapi32.dll")]
    static extern uint LsaOpenPolicy(IntPtr systemName, ref LSA_OBJECT_ATTRIBUTES attributes, int access, out IntPtr handle);
    [DllImport("advapi32.dll")]
    static extern uint LsaAddAccountRights(IntPtr handle, byte[] sid, LSA_UNICODE_STRING[] rights, int count);
    [DllImport("advapi32.dll")]
    static extern uint LsaRemoveAccountRights(IntPtr handle, byte[] sid, [MarshalAs(UnmanagedType.U1)] bool allRights, LSA_UNICODE_STRING[] rights, int count);
    [DllImport("advapi32.dll")]
    static extern uint LsaClose(IntPtr handle);
    [DllImport("advapi32.dll")]
    static extern int LsaNtStatusToWinError(uint status);

    const int POLICY_ALL_ACCESS = 0x000F0FFF;
    const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;

    static void Check(uint status)
    {
        if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    }

    static IntPtr Open()
    {
        LSA_OBJECT_ATTRIBUTES attributes = new LSA_OBJECT_ATTRIBUTES();
        attributes.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
        IntPtr handle;
        Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, POLICY_ALL_ACCESS, out handle));
        return handle;
    }

    static byte[] Bytes(string sid)
    {
        SecurityIdentifier id = new SecurityIdentifier(sid);
        byte[] bytes = new byte[id.BinaryLength];
        id.GetBinaryForm(bytes, 0);
        return bytes;
    }

    public static void Grant(string sid, string right)
    {
        IntPtr handle = Open();
        try
        {
            LSA_UNICODE_STRING[] rights = new LSA_UNICODE_STRING[1];
            rights[0].Buffer = right;
            rights[0].Length = (ushort)(right.Length * 2);
            rights[0].MaximumLength = (ushort)(right.Length * 2 + 2);
            Check(LsaAddAccountRights(handle, Bytes(sid), rights, 1));
        }
        finally { LsaClose(handle); }
    }

    public static void RevokeAll(string sid)
    {
        IntPtr handle = Open();
        try
        {
            uint status = LsaRemoveAccountRights(handle, Bytes(sid), true, null, 0);
            if (status != STATUS_OBJECT_NAME_NOT_FOUND) Check(status);
        }
        finally { LsaClose(handle); }
    }
}
'@

function Invoke-Icacls {
  & icacls.exe @args | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls $($args -join ' ') 실패 (종료 코드 $LASTEXITCODE)" }
}

# Stopping the task ends everything it started at once; a Minecraft server ended that way doesn't save its world.
function Assert-NoGameServers {
  $prefix = "$DataDir\"
  $running = @(Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  })
  if ($running.Count) {
    throw "실행 중인 마인크래프트 서버가 $($running.Count)개 있습니다. 포털에서 서버를 모두 정지한 뒤 다시 실행하세요 (지금 진행하면 월드가 저장되지 않고 꺼집니다)."
  }
}

function Stop-PortalTask {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq 'Running') {
    Assert-NoGameServers
    Stop-ScheduledTask -TaskName $TaskName
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 500
    }
  }
}

$user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
# Folders given with -DenyWrite are remembered in a list (kept where only administrators can change it), so a later
# run and -Remove cover them without being told again.
$ListFile = Join-Path $NodeDir 'write-denied.txt'
$given = @($DenyWrite | Where-Object { $_ } | ForEach-Object {
  $full = [IO.Path]::GetFullPath($_)
  if ($full.Length -gt 3) { $full.TrimEnd('\') } else { $full } # keep the backslash of a drive root such as D:\
})
$remembered = @(if (Test-Path -LiteralPath $ListFile) { Get-Content -LiteralPath $ListFile | Where-Object { $_ } })
$extra = @($remembered + $given | Sort-Object -Unique)
$protected = @($Root) + $extra

if ($Remove) {
  Stop-PortalTask
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  if ($user) {
    $sid = $user.SID.Value
    foreach ($path in @($DataDir) + $protected) {
      if (Test-Path -LiteralPath $path) { Invoke-Icacls $path /remove "*$sid" /Q }
    }
    [McfLsa]::RevokeAll($sid)
    Remove-LocalUser -Name $Account
  }
  Remove-ItemProperty -Path $HideKey -Name $Account -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $NodeDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "해제했습니다: 예약 작업 $TaskName, 계정 $Account, 권한 항목, $NodeDir" -ForegroundColor Green
  Write-Host "  방화벽 규칙은 그대로입니다. 포털을 직접 실행해 쓸 거라면 firewall-setup.bat을 다시 실행하세요."
  exit 0
}

# ---------- checks before anything is changed ----------
if (-not (Test-Path -LiteralPath (Join-Path $Root 'server\index.js'))) { throw "포털 폴더가 아닙니다 (server\index.js 없음): $Root" }
if (-not (Test-Path -LiteralPath (Join-Path $Root 'node_modules\express'))) { throw "패키지가 설치되어 있지 않습니다. $Root 에서 npm install --omit=dev 를 먼저 실행하세요." }
if (-not $NodeSource) { $NodeSource = (Get-Command node.exe -ErrorAction Stop).Source }
$nodeVersion = (& $NodeSource -v) -replace '^v', ''
if ([version]$nodeVersion -lt [version]'18.17') { throw "Node.js 18.17 이상이 필요합니다 (지금: $nodeVersion)." }
foreach ($path in $given) {
  if (-not (Test-Path -LiteralPath $path)) { throw "-DenyWrite 폴더가 없습니다: $path" }
}
if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') { Assert-NoGameServers }

# ---------- 1. account ----------
# Nobody ever types this password. It is random, handed to Task Scheduler below (which keeps it to log the account
# on for the task) and then forgotten; every run of this script sets a new one. An existing account gets it only in
# step 5, so that a failure before then leaves the registered task with a password that still works.
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$password = 'Aa1!' + [Convert]::ToBase64String($bytes)
$securePassword = ConvertTo-SecureString $password -AsPlainText -Force
if (-not $user) {
  $user = New-LocalUser -Name $Account -Password $securePassword -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires `
    -FullName 'Minecraft Server Farm' -Description '마인크래프트 서버 팜 포털 실행 전용 (로그인하지 않는 계정)'
  Write-Host "계정을 만들었습니다: $Account"
}
$sid = $user.SID.Value
try {
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $sid # BUILTIN\Users: an ordinary user, nothing more
} catch {
  if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }
}
[McfLsa]::Grant($sid, 'SeBatchLogonRight')
if (-not (Test-Path $HideKey)) { New-Item -Path $HideKey -Force | Out-Null }
New-ItemProperty -Path $HideKey -Name $Account -Value 0 -PropertyType DWord -Force | Out-Null

# ---------- 2. node.exe where the account can read it and only administrators can change it ----------
New-Item -ItemType Directory -Path $NodeDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $Node)) {
  Copy-Item -LiteralPath $NodeSource -Destination $Node
} elseif ((Get-FileHash -LiteralPath $Node).Hash -ne (Get-FileHash -LiteralPath $NodeSource).Hash) {
  Stop-PortalTask # a portal started from the old copy keeps the file open
  Copy-Item -LiteralPath $NodeSource -Destination $Node -Force
}

# ---------- 3. folder permissions ----------
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
if ($extra.Count) { Set-Content -LiteralPath $ListFile -Value $extra -Encoding UTF8 }
foreach ($path in $protected) {
  if (-not (Test-Path -LiteralPath $path)) {
    Write-Host "쓰기 금지를 건너뜁니다 (지금 없는 폴더): $path" -ForegroundColor Yellow
    continue
  }
  $own = (Get-Acl -LiteralPath $path).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])
  $has = [bool]($own | Where-Object { $_.AccessControlType -eq 'Deny' -and $_.IdentityReference.Value -eq $sid })
  # A big folder takes minutes, so one remembered from an earlier run is left alone while its entry is still there.
  # The project folder and the folders named on this run are redone; the old entry is taken out first, because
  # icacls adds another copy each time instead of replacing it.
  if ($has -and $path -ne $Root -and $given -notcontains $path) {
    Write-Host "쓰기 금지가 이미 적용되어 있습니다: $path"
    continue
  }
  Write-Host "쓰기 금지 적용 중: $path (큰 폴더는 몇 분 걸립니다)"
  if ($has) { Invoke-Icacls $path /remove:d "*$sid" /Q }
  Invoke-Icacls $path /deny "*${sid}:(OI)(CI)$WriteRights" /Q
}
# Set on data\ itself, so it is weighed before the denial inherited from the folders above it.
Invoke-Icacls $DataDir /grant "*${sid}:(OI)(CI)M" /Q

# ---------- 4. firewall rules for the new node.exe path ----------
& (Join-Path $PSScriptRoot 'firewall-setup.ps1') -DataDir $DataDir -PortalPort $Port
if ($LASTEXITCODE -ne 0) { throw '방화벽 규칙을 등록하지 못했습니다. 위 오류를 확인하세요.' }

# ---------- 5. task ----------
$quote = { param($s) $s.Replace("'", "''") }
$proxy = if ($TrustProxy) { "`$env:TRUST_PROXY='$TrustProxy'; " } else { '' }
$command = "Set-Location -LiteralPath '$(& $quote $Root)'; $proxy& '$(& $quote $Node)' server\index.js *>> '$(& $quote $DataDir)\portal.log'"
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -WindowStyle Hidden -Command `"$command`"" -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT30S'
$settings =New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
# Everything above leaves a running portal alone; it is only stopped now, right before its replacement starts.
Stop-PortalTask
Set-LocalUser -Name $Account -Password $securePassword
# Registered with the account's password ("run whether the user is logged on or not"). The variant without a stored
# password (S4U) was refused with "access denied" for another account when this script ran in an elevated SSH session.
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -User "$env:COMPUTERNAME\$Account" -Password $password -RunLevel Limited -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

# ---------- did it come up, and as whom? ----------
$owner = $null
$deadline = (Get-Date).AddSeconds(45)
do {
  Start-Sleep -Seconds 2
  $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    if ($process) { $owner = (Invoke-CimMethod -InputObject $process -MethodName GetOwner).User }
  }
} until ($owner -or (Get-Date) -gt $deadline)

Write-Host ''
if ($owner -eq $Account) {
  Write-Host "등록했습니다: $TaskName (부팅 30초 뒤, $Account 계정으로 실행)" -ForegroundColor Green
  Write-Host "  포털이 지금 $Account 계정으로 포트 $Port 에서 실행 중입니다."
  Write-Host "  Node $nodeVersion : $Node"
  Write-Host "  로그: $DataDir\portal.log"
  if ($TrustProxy) { Write-Host "  신뢰하는 프록시: $TrustProxy" }
  else { Write-Host '  TRUST_PROXY가 없습니다. nginx 뒤에서 쓴다면 -TrustProxy <nginx 주소> 를 붙여 다시 실행하세요.' -ForegroundColor Yellow }
  exit 0
}
$result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
if ($owner) {
  Write-Host "포트 $Port 를 $owner 계정의 다른 프로그램이 쓰고 있어 포털이 뜨지 못했습니다. 그 프로그램을 끄고 다시 실행하세요." -ForegroundColor Red
} else {
  Write-Host ("작업은 등록했지만 포털이 뜨지 않았습니다 (마지막 실행 결과 0x{0:X})." -f $result) -ForegroundColor Red
  Write-Host "  $DataDir\portal.log 의 마지막 줄과 작업 스케줄러의 $TaskName 기록을 확인하세요."
}
exit 1
