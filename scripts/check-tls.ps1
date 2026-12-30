$ErrorActionPreference = 'Stop'
$key=[System.Security.Cryptography.ECDsa]::Create([System.Security.Cryptography.ECCurve+NamedCurves]::nistP256)
$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=shop.example.org',$key,[System.Security.Cryptography.HashAlgorithmName]::SHA256)
$san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName('shop.example.org')
$req.CertificateExtensions.Add($san.Build())
$cert=$req.CreateSelfSigned([datetimeoffset]::UtcNow.AddMinutes(-1),[datetimeoffset]::UtcNow.AddMinutes(10))
try {
  @{cert=$cert.ExportCertificatePem();key=$key.ExportPkcs8PrivateKeyPem()} | ConvertTo-Json -Compress | node "$PSScriptRoot/check-tls.js"
  if($LASTEXITCODE){exit $LASTEXITCODE}
}finally{$cert.Dispose();$key.Dispose()}
