-- Offline door scans carry a per-device id, so a retried sync never logs or applies a scan twice.
ALTER TABLE "CheckIn" ADD COLUMN "clientScanId" TEXT;

CREATE UNIQUE INDEX "CheckIn_deviceId_clientScanId_key" ON "CheckIn"("deviceId", "clientScanId");
