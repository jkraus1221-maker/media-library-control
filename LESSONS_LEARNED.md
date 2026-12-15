# Lessons Learned

## 2026-12-15: Frontend JavaScript Debugging

### The Problem
Page was stuck on "loading..." and dashboard wouldn't render. Multiple attempts to fix by adding null checks failed because I wasn't verifying the fixes actually worked.

### What Went Wrong
1. **Guessed without testing**: Added null checks one by one without verifying each fix worked
2. **Didn't use available tools**: Had `desktop_preview` available but didn't use it to actually load and test the page
3. **Claimed success prematurely**: Said "should work now" without actually checking if it did
4. **Wasted user's time**: Made them refresh multiple times hoping it would work

### The Right Approach
1. **Make the fix**
2. **Restart the server** (if server-side changes)
3. **Load the page in desktop_preview** to actually see if it renders
4. **Check the actual output** before claiming success
5. **If it still doesn't work, admit it** and ask for browser console errors instead of guessing

### Rules Going Forward
- **NEVER claim a fix works without verifying it**
- **ALWAYS use desktop_preview to test frontend changes**
- **If you can't verify, say "I can't verify this works" instead of guessing**
- **Ask for browser console errors when stuck** instead of blindly adding fixes

### Technical Notes
- Server was timing out on startup because it ran a full scan synchronously
- Fix: Run initial scan in background so server responds immediately
- Frontend had multiple DOM elements being accessed without null checks
- Elements that were removed from HTML but still referenced in JS caused crashes

---

**Remember**: The user's time is valuable. Verify your work before saying it's done.
