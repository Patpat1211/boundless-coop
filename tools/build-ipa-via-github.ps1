param(
  [Parameter(Mandatory = $true)]
  [string]$RepoUrl
)

$ErrorActionPreference = "Stop"

# Normalize https://github.com/OWNER/REPO(.git)
$clean = $RepoUrl.Trim().TrimEnd('/')
if ($clean.EndsWith('.git')) { $clean = $clean.Substring(0, $clean.Length - 4) }
if ($clean -notmatch 'github\.com[:/]([^/]+)/([^/]+)$') {
  throw "RepoUrl phải có dạng https://github.com/<user>/<repo>"
}
$owner = $Matches[1]
$repo = $Matches[2]

Write-Host "1. Đang cấu hình remote origin -> $RepoUrl ..."
if ((git remote) -contains "origin") {
  git remote set-url origin $RepoUrl
} else {
  git remote add origin $RepoUrl
}

Write-Host "2. Đang đẩy mã nguồn (không chứa ROM/save) lên nhánh main để kích hoạt macOS Xcode build..."
git push -u origin main --force

$releaseApi = "https://api.github.com/repos/$owner/$repo/releases/tags/latest-ipa"
$runsApi = "https://api.github.com/repos/$owner/$repo/actions/runs?per_page=1"
$outIpa = Join-Path (Get-Location) "BoundlessCoop-iOS-AltServer.ipa"

Write-Host "3. Đang chờ GitHub Actions macOS-15 biên dịch BoundlessCoop-iOS-AltServer.ipa (~2-3 phút)..."
for ($i = 1; $i -le 45; $i++) {
  Start-Sleep -Seconds 10
  try {
    $runs = Invoke-RestMethod -Uri $runsApi -Headers @{ "User-Agent" = "BoundlessCoopBuilder" } -ErrorAction Stop
    if ($runs.workflow_runs.Count -gt 0) {
      $r = $runs.workflow_runs[0]
      Write-Host "   [+$($i*10)s] Trạng thái build: $($r.status) / $($r.conclusion)"
      if ($r.status -eq "completed" -and $r.conclusion -ne "success") {
        throw "Build trên GitHub Actions thất bại: $($r.html_url)"
      }
      if ($r.status -eq "completed" -and $r.conclusion -eq "success") {
        $rel = Invoke-RestMethod -Uri $releaseApi -Headers @{ "User-Agent" = "BoundlessCoopBuilder" } -ErrorAction Stop
        $asset = $rel.assets | Where-Object { $_.name -eq "BoundlessCoop-iOS-AltServer.ipa" } | Select-Object -First 1
        if ($asset) {
          Write-Host "4. Đang tải BoundlessCoop-iOS-AltServer.ipa về thư mục dự án..."
          Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $outIpa
          Write-Host "✅ XONG! File IPA đã sẵn sàng để cài qua AltServer tại: $outIpa"
          exit 0
        }
      }
    }
  } catch {
    # Nếu repo ở chế độ Private không đọc được API ẩn danh, người dùng tải từ tab Releases/Actions
  }
}

Write-Host "Nếu bạn để repo Private, hãy tải trực tiếp BoundlessCoop-iOS-AltServer.ipa tại: https://github.com/$owner/$repo/releases"
