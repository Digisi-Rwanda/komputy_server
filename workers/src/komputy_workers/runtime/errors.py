class UserFacingError(Exception):
    """Expected failure shown to the user (e.g. EC-12); never retried."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
