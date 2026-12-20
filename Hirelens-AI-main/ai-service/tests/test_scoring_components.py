from app.services.scoring_engine import calculate_score


def test_interview_is_excluded_and_weights_renormalize():
    without_interview = calculate_score(80, 100, 60, 40)
    assert without_interview == 61.43


def test_interview_contributes_when_present():
    with_interview = calculate_score(80, 100, 60, 40, interview=90)
    assert with_interview == 67.78
