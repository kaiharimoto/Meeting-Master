"""Spellings the room corrected on the map: kept for good, told to the model,
and enforced on its answer (pipeline/mapterms.py)."""

from app.models import MapPoint, MapSubject, NowLine, TimelineMap
from app.pipeline import mapterms

AUTH = {"Authorization": "Bearer test-token"}


def _payload():
    return {"transcriptWindow": "[12] Prya: the Kaiser renewal is twelve percent up.",
            "attendees": ["Priya"], "elapsedMin": 12}


def test_clean_drops_blanks_repeats_and_self_undoing_pairs():
    terms = mapterms.clean([
        {"wrong": "Prya", "right": "Priya"},
        {"wrong": " ", "right": "x"},
        {"wrong": "same", "right": "same"},
        {"wrong": "prya", "right": "Priya N."},  # newer wins, case-insensitively
        "not a pair",
    ])
    assert terms == [{"wrong": "prya", "right": "Priya N."}]


def test_whole_words_only_and_case_insensitive():
    terms = [{"wrong": "Al", "right": "Alan"}]
    assert mapterms.apply_text("al said Allergy clinic", terms) == "Alan said Allergy clinic"


def test_the_list_is_capped_newest_kept(tmp_path, monkeypatch):
    items = [{"wrong": f"w{i}", "right": f"r{i}"} for i in range(mapterms.MAX_TERMS + 10)]
    kept = mapterms.save(items)
    assert len(kept) == mapterms.MAX_TERMS
    assert kept[-1]["wrong"] == f"w{mapterms.MAX_TERMS + 9}"
    assert len(mapterms.prompt_block(kept)) <= mapterms.PROMPT_CHARS + 200
    mapterms.save([])


def test_routes_keep_the_list_between_meetings(client):
    assert client.put("/live/terms", json={"terms": []}, headers=AUTH).status_code == 200
    r = client.post("/live/terms", json={"terms": [{"wrong": "Prya", "right": "Priya"}]}, headers=AUTH)
    assert r.status_code == 200
    r = client.post("/live/terms", json={"terms": [{"wrong": "Kaiser Permanenty", "right": "Kaiser Permanente"}]}, headers=AUTH)
    got = client.get("/live/terms", headers=AUTH).json()["terms"]
    assert [t["right"] for t in got] == ["Priya", "Kaiser Permanente"]
    assert mapterms.path().exists()
    assert client.get("/live/terms").status_code == 401
    client.put("/live/terms", json={"terms": []}, headers=AUTH)


def test_the_map_is_told_and_held_to_them(client, monkeypatch):
    from app.pipeline import extract

    client.put("/live/terms", json={"terms": [{"wrong": "Prya", "right": "Priya"}]}, headers=AUTH)
    seen = {}

    async def model(client_, settings, system, user, **kwargs):
        seen.setdefault("users", []).append(user)
        if "NOW line" in system:
            return {"subject": "", "title": "Prya's renewal", "gist": "Prya reports the quote"}
        # The small model writes what it heard, told or not.
        return {"subjects": [{"id": "s1", "title": "Prya's renewal", "visits": [12],
                              "points": [{"kind": "point", "text": "Prya: twelve percent up", "who": "Prya", "at": 12}]}]}

    monkeypatch.setattr(extract._ollama, "chat_json", model)
    try:
        m = client.post("/live/map", json=_payload(), headers=AUTH).json()
        assert '"Prya" -> "Priya"' in seen["users"][0]
        s = m["subjects"][0]
        assert s["title"] == "Priya's renewal"
        assert s["points"][0]["text"] == "Priya: twelve percent up"
        assert s["points"][0]["who"] == "Priya"

        n = client.post("/live/now", json={"transcriptWindow": "Prya: hello there everyone",
                                            "subjects": []}, headers=AUTH).json()
        assert '"Prya" -> "Priya"' in seen["users"][1]
        assert n["gist"] == "Priya reports the quote"
    finally:
        client.put("/live/terms", json={"terms": []}, headers=AUTH)


def test_apply_map_and_now_touch_every_text_field():
    terms = [{"wrong": "Prya", "right": "Priya"}]
    m = TimelineMap(subjects=[MapSubject(id="s1", title="Prya", points=[
        MapPoint(text="Prya", short="Prya", who="Prya")])])
    p = mapterms.apply_map(m, terms).subjects[0]
    assert (p.title, p.points[0].text, p.points[0].short, p.points[0].who) == ("Priya",) * 4
    assert mapterms.apply_now(NowLine(title="Prya", gist="Prya"), terms).gist == "Priya"
