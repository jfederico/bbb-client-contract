"""Read BigBlueButton source files at a git ref, without touching the working tree."""
import os
import re
import subprocess


def contract_version():
    """The contract version, from VERSION at the repository root (semantic versioning)."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION")) as fh:
        return fh.read().strip()


class BBBSource:
    def __init__(self, repo, ref="HEAD"):
        self.repo = repo
        self.ref = ref
        self.commit = self._git("rev-parse", ref).strip()
        self.describe = self._git("describe", "--tags", "--always", ref).strip()

    def _git(self, *args):
        return subprocess.run(["git", "-C", self.repo, *args],
                              capture_output=True, text=True, check=True).stdout

    def ls(self, path):
        out = self._git("ls-tree", "-r", "--name-only", self.ref, "--", path)
        return [p for p in out.splitlines() if p]

    def show(self, path):
        return self._git("show", f"{self.ref}:{path}")

    def html5_gql_identifiers(self):
        """Every identifier that appears inside a gql`...` document in the html5 client."""
        docs = []
        for p in self.ls("bigbluebutton-html5/imports"):
            if re.search(r"\.(ts|tsx|js|jsx)$", p):
                docs += re.findall(r"gql\s*`(.*?)`", self.show(p), re.S)
        idents = set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", "\n".join(docs)))
        self.html5_docs = docs
        return idents, len(docs)

    def provenance(self):
        # Not the ref name as typed ("HEAD", a branch): only what identifies the source, so that
        # regenerating from the same commit gives the same files.
        return {"contractVersion": contract_version(), "source": "bigbluebutton",
                "describe": self.describe, "commit": self.commit}
