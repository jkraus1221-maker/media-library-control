# Sonarr Synchronization Issue

## Problem
Sonarr (running in Docker on CT 101 at 10.10.1.165) is configured with root folder `/mnt/tv`, but the actual TV library is at `/mnt/kraushouse/Plex/TV` on the NAS.

## Impact
- **Bazarr reports 78.8% TV coverage** — based on Sonarr's database (308 series, 30,932 episode files)
- **Media Library Control reports 14.7% TV coverage** — based on actual files on disk (30,716 videos)
- **The numbers don't match** because Sonarr can't see the actual files

## Root Cause
The Sonarr Docker container has `/mnt/tv` mounted, but it's not pointing to `/mnt/kraushouse/Plex/TV`. Either:
1. The volume mount is wrong
2. The volume mount is missing
3. The mount points to an empty directory

## Evidence
- Sonarr API reports `/mnt/tv` as "accessible: true" with 19TB free space
- All 308 series have paths like `/mnt/tv/Show Name`
- 297 series have episode files tracked in Sonarr
- But the actual files are at `/mnt/kraushouse/Plex/TV` on the NAS

## Solution
Fix the Docker volume mapping on CT 101:

1. SSH to CT 101 (10.10.1.165) as root
2. Check Sonarr's Docker configuration:
   ```bash
   docker inspect sonarr
   # or check docker-compose.yml
   ```
3. Update the volume mount to map the TV library correctly:
   ```yaml
   volumes:
     - /mnt/kraushouse/Plex/TV:/mnt/tv
   ```
4. Restart the Sonarr container:
   ```bash
   docker restart sonarr
   ```

## Alternative Solutions
- **Option B:** Create a symlink inside the Sonarr container from `/mnt/tv` to the actual path
- **Option C:** Update Sonarr's root folder to use the actual path (if the container can see it)

## Next Steps
After fixing the volume mount:
1. Trigger a rescan in Sonarr
2. Verify that Sonarr can see the actual episode files
3. Check that Bazarr's coverage numbers now match reality
4. Ensure no duplicate downloads occur

## Files
- TV library path: `/mnt/kraushouse/Plex/TV`
- Sonarr root folder: `/mnt/tv` (incorrect)
- Sonarr version: 4.0.20.3014 (Docker)
- Sonarr host: CT 101 (10.10.1.165)
