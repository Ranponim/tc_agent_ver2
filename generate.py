"""Generate pairwise test cases + expected outputs for login function."""
from allpairspy import AllPairs

# Parameters with value aliases
parameters = [
    ["Valid", "Invalid", "Empty", "Locked"],          # Username
    ["Valid", "Invalid", "Empty"],                    # Password
    ["Enabled", "Disabled"],                          # 2FA
    ["Checked", "Unchecked"],                         # RememberMe
    ["0", "1", "4", "5"],                             # PrevFailures
]

# Constraints - filter supports partial tuples during progressive generation
# Constraints - filter supports partial tuples during progressive generation
def is_valid_combination(values):
    keys = ["username", "password", "twofa", "remember", "prevf"]
    d = dict(zip(keys, values))
    u = d.get("username")
    p = d.get("password")
    f = d.get("prevf")
    if u == "Locked" and p in ("Valid", "Empty"):
        return False
    if u == "Empty" and p not in (None, "Empty"):
        return False
    if p == "Empty" and u not in (None, "Empty"):
        return False
    if p == "Valid" and u not in (None, "Valid"):
        return False
    if f == "5":
        if u not in (None, "Valid"):
            return False
        if p not in (None, "Invalid"):
            return False
    return True

keys = ["username", "password", "twofa", "remember", "prevf"]
pairs = AllPairs(parameters, filter_func=is_valid_combination)
cases = [list(p) for p in pairs]

# Compute expected output for each case
def expected(row):
    username, password, twofa, remember, prevf = row
    pf = int(prevf)

    # Locked account due to 5 failures
    if pf >= 5:
        return "REJECT: Account locked (after 5 failed attempts)"

    # Account already locked (administrative)
    if username == "Locked":
        return "REJECT: Account locked"

    # Missing input
    if username == "Empty" or password == "Empty":
        return "REJECT: Username and password required"

    # Invalid credentials
    if username == "Invalid" or password == "Invalid":
        return f"REJECT: Invalid credentials (failures: {pf+1}/5)"

    # At this point username=Valid, password=Valid
    # 2FA flow
    if twofa == "Enabled":
        prompt = "PROMPT: 2FA code required"
    else:
        prompt = "SUCCESS: Login granted (no 2FA)"

    # RememberMe semantics
    if remember == "Checked":
        return f"{prompt} - persisted session (30 days)"
    else:
        return f"{prompt} - session-only (browser closed)"
    return prompt

# Output in PICT-ish format
print("Username\tPassword\tTwoFactorAuth\tRememberMe\tPrevFailures")
for r in cases:
    print("\t".join(r))

# Save pretty markdown-equivalent
with open("cases.txt", "w", encoding="utf-8") as f:
    f.write("Username\tPassword\tTwoFactorAuth\tRememberMe\tPrevFailures\tExpectedOutput\n")
    for r in cases:
        f.write("\t".join(r) + "\t" + expected(r) + "\n")

print(f"\nTotal cases: {len(cases)}")
