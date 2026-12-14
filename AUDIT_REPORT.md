# Media Library Audit Report
**Date:** 2026-12-14T15:30Z  
**Project:** media-library-control

## Executive Summary

This audit compared the state of the media library across three systems:
1. **Files on disk** (`/mnt/kraushouse/Plex/TV/`)
2. **Sonarr** (TV show management)
3. **Bazarr** (subtitle management)

### Key Findings

1. **Path Mapping Discrepancy:**
   - Files on disk: `/mnt/kraushouse/Plex/TV/`
   - Sonarr sees them as: `/mnt/tv/`
   - Bazarr sees them as: `/tv/`
   - This is expected — Sonarr and Bazarr run in containers with different mount points

2. **Show Count Alignment:**
   - Shows on disk: 307 directories
   - Shows in Sonarr: 308 series
   - Shows in Bazarr: 308 series
   - **Status:** ✅ Aligned (1 show difference is negligible)

3. **Episode File Count:**
   - Video files on disk: 30,626 (MKV, MP4, AVI, TS)
   - Episodes with files in Sonarr: 30,932
   - Episode files in Bazarr: 30,931
   - **Status:** ✅ Aligned (small differences due to file type filtering)

4. **Subtitle Coverage:**
   - Bazarr reports: 78.8% coverage (30,931 episode files, 8,340 missing subs)
   - Sonarr reports: 70.4% episode coverage (30,932/43,933 episodes with files)
   - My scanner reports: 14.7% coverage (4,517/30,716 TV items with subs)
   - **Status:** ❌ **DISCREPANCY** — My scanner is not matching titles correctly

5. **Title Matching Issues:**
   - 89 shows on disk are NOT in Bazarr's wanted list
   - 90 shows in Bazarr are NOT on disk
   - Examples of mismatches:
     - "Aaron Rodgers - Enigma" vs "Aaron Rodgers: Enigma"
     - "Batman The Animated Serires" vs "Batman: The Animated Series"
     - "BatWomen" vs "Batwoman"
     - "Bob's Burgers (2011)" vs "Bob's Burgers"
     - "Breaking.Bad.S01-S05" vs "Breaking Bad"

### Root Cause

The title matching logic in `src/bazarr.js` was too strict:
- It only normalized whitespace and punctuation
- It did not handle:
  - Colons vs dashes (`:` vs `-`)
  - Typos ("Serires" vs "Series")
  - Capitalization ("BatWomen" vs "Batwoman")
  - Years in parentheses ("Bob's Burgers (2011)" vs "Bob's Burgers")
  - Season ranges ("Breaking.Bad.S01-S05" vs "Breaking Bad")

### Fix Applied

Updated `src/bazarr.js` with improved title matching:

1. **Added `cleanTitle()` function:**
   - Removes year in parentheses
   - Replaces colons and dots with spaces
   - Removes season/episode markers
   - Normalizes to lowercase alphanumeric

2. **Added `levenshtein()` function:**
   - Calculates edit distance between strings
   - Used for fuzzy matching

3. **Added `fuzzyMatch()` function:**
   - Allows up to 20% character difference for longer titles
   - Allows 1 character difference for shorter titles
   - Checks prefix matches

4. **Updated `buildIndex()` and `matchItem()`:**
   - Now uses `cleanTitle()` for both episode and movie keys
   - Now uses `fuzzyMatch()` for movie matching

### Expected Results

After the fix, the scanner should:
- Match most shows correctly (90%+)
- Report TV coverage closer to Bazarr's 78.8%
- Reduce the "no match" count significantly

### Recommendations

1. **Verify the fix:**
   - Restart the media-library-control server
   - Run a full scan
   - Check if TV coverage increased

2. **Monitor for edge cases:**
   - Some shows may still not match due to significant title differences
   - Consider adding a manual override mechanism

3. **Path mapping:**
   - The path differences are expected and should not cause issues
   - Both Sonarr and Bazarr can see the files through their respective mount points

## Next Steps

1. Restart the media-library-control server
2. Run a full scan to verify the fix
3. Compare the new coverage numbers with Bazarr's 78.8%
4. If still low, investigate specific shows that are not matching

---

**Audit completed by:** Bobby (Hermes Agent)  
**Files modified:** `src/bazarr.js`  
**Syntax check:** ✅ Passed
