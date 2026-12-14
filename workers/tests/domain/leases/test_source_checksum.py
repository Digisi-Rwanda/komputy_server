"""The journal batch's source checksum must be the same bytes in the worker and the API (leases-close.service
sourceChecksum, domain/leases sourceChecksumText): the API recomputes it to tell a draft batch is out of date."""

from komputy_workers.leases.common import checksum


def test_same_digest_as_the_api():
    books = [["01J0A", "c1", "m1"], ["01J0B", "c2", "m2"]]
    assert checksum({"books": books, "fx": ["01FX1", "01FX2"]}) == "31e513659a9716e5efcb4030fc76e33464445624dcbde0f675718061ec7e1f76"
    assert checksum({"books": [], "fx": []}) == "05fc2500a920b2a41b3f3d07079d1866b76b81fa5c6c60ed2a4ef41db8cef92d"


def test_a_rebuild_or_a_rate_changes_it():
    base = {"books": [["01J0A", "c1", "m1"]], "fx": ["01FX1"]}
    assert checksum(base) != checksum({"books": [["01J0A", "c1", "m2"]], "fx": ["01FX1"]})
    assert checksum(base) != checksum({"books": [["01J0A", "c1", "m1"]], "fx": ["01FX1", "01FX2"]})
