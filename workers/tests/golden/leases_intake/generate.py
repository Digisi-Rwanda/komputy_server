"""Synthetic lease contracts for the intake golden set: `python generate.py <dir>` writes the PDFs; expected.json holds
the values a correct extraction returns (the same CONTRACTS data, so the two never drift)."""

import json
import sys
from pathlib import Path

CONTRACTS = [
    {"file": "office_kigali.pdf", "expected": {"lease_ref": "LA-2027-014", "lessor": "Vision City Estates Ltd", "currency": "RWF", "commencement_date": "2027-01-01", "end_date": "2031-12-31", "frequency": "monthly", "timing": "advance", "rent_free_months": "2", "deposit": "9000000"},
     "payments": [["2027-01-01", "2028-12-31", "4500000"], ["2029-01-01", "2031-12-31", "4725000"]], "options": [["extension", "2036-12-31"]],
     "text": ["LEASE AGREEMENT No. LA-2027-014", "between Vision City Estates Ltd (the Lessor) and Zenith Bank Plc (the Lessee).", "1. Premises: Office floors 3 and 4, KN 4 Ave, Kigali.",
              "2. Term: commencing on 1 January 2027 and ending on 31 December 2031.", "3. Rent: RWF 4,500,000 per month, payable monthly in advance, from 1 January 2027 to 31 December 2028,",
              "and RWF 4,725,000 per month from 1 January 2029 to 31 December 2031.", "4. Rent free: the first 2 months of the term are rent free.", "5. Deposit: RWF 9,000,000 payable on signature.",
              "6. Renewal: the Lessee may extend the lease to 31 December 2036 by notice given before 30 June 2031."]},
    {"file": "fleet_hilux.pdf", "expected": {"lease_ref": "RML-FL-0732", "lessor": "Rwanda Motor Leasing Ltd", "currency": "RWF", "commencement_date": "2027-02-01", "end_date": "2030-01-31", "frequency": "monthly", "timing": "arrears", "asset_class": "vehicles"},
     "payments": [["2027-02-01", "2030-01-31", "1850000"]], "options": [],
     "text": ["VEHICLE LEASE SCHEDULE RML-FL-0732", "Lessor: Rwanda Motor Leasing Ltd. Lessee: Zenith Bank Plc.", "Vehicles: four (4) Toyota Hilux double cab.",
              "Lease period: 36 months from 1 February 2027 to 31 January 2030.", "Rental: RWF 1,850,000 per month for all four vehicles, payable monthly in arrears."]},
    {"file": "generator_cpi.pdf", "expected": {"lease_ref": "EQ-5531", "lessor": "PowerGen Africa SA", "currency": "USD", "commencement_date": "2027-07-01", "end_date": "2032-06-30", "frequency": "quarterly", "timing": "advance"},
     "payments": [["2027-07-01", "2032-06-30", "18000"]], "options": [],
     "text": ["EQUIPMENT LEASE EQ-5531", "Lessor: PowerGen Africa SA. Equipment: one 500 kVA standby generator.", "Term: 1 July 2027 to 30 June 2032.",
              "Rent: USD 18,000 per quarter, payable quarterly in advance, adjusted every 1 July by the Rwanda CPI (base: June 2027)."]},
    {"file": "land_musanze.pdf", "expected": {"lease_ref": "LND-77", "lessor": "Musanze District", "currency": "RWF", "commencement_date": "2027-01-01", "end_date": "2046-12-31", "frequency": "annual", "timing": "advance", "asset_class": "land"},
     "payments": [["2027-01-01", "2046-12-31", "12000000"]], "options": [],
     "text": ["LAND LEASE LND-77", "Lessor: Musanze District. Plot UPI 4/03/05/1234, 2 hectares.", "Term: twenty (20) years from 1 January 2027 to 31 December 2046.",
              "Annual rent: RWF 12,000,000 per annum, payable annually in advance."]},
    {"file": "it_servers.pdf", "expected": {"lease_ref": "ITL-2027-3", "lessor": "Datacore Leasing Ltd", "currency": "USD", "commencement_date": "2027-03-01", "end_date": "2030-02-28", "frequency": "monthly", "timing": "advance", "purchase_option_price": "5000"},
     "payments": [["2027-03-01", "2030-02-28", "4200"]], "options": [["purchase", ""]],
     "text": ["IT EQUIPMENT LEASE ITL-2027-3", "Lessor: Datacore Leasing Ltd. Equipment: 12 rack servers.", "Term: 1 March 2027 to 28 February 2030.",
              "Rent: USD 4,200 per month in advance, of which USD 600 per month is a maintenance service charge.", "Purchase option: at the end of the term the Lessee may buy the equipment for USD 5,000."]},
    {"file": "retail_steps.pdf", "expected": {"lease_ref": "RT-09", "lessor": "Kigali Heights Ltd", "currency": "RWF", "commencement_date": "2027-04-01", "end_date": "2030-03-31", "frequency": "monthly", "timing": "advance"},
     "payments": [["2027-04-01", "2028-03-31", "2000000"], ["2028-04-01", "2029-03-31", "2100000"], ["2029-04-01", "2030-03-31", "2200000"]], "options": [["termination", ""]],
     "text": ["RETAIL LEASE RT-09", "Lessor: Kigali Heights Ltd. Shop G-12.", "Term: three years from 1 April 2027 to 31 March 2030.",
              "Rent payable monthly in advance: year 1 RWF 2,000,000 per month (1 April 2027 to 31 March 2028); year 2 RWF 2,100,000 per month",
              "(1 April 2028 to 31 March 2029); year 3 RWF 2,200,000 per month (1 April 2029 to 31 March 2030).", "Break: either party may terminate on 31 March 2029 with six months notice."]},
]


def write(out: Path) -> list[Path]:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    out.mkdir(parents=True, exist_ok=True)
    paths = []
    for c in CONTRACTS:
        p = out / c["file"]
        cv = canvas.Canvas(str(p), pagesize=A4)
        y = 800
        for line in c["text"]:
            cv.drawString(40, y, line)
            y -= 18
        cv.showPage()
        cv.drawString(40, 800, "Signed for and on behalf of the parties.")
        cv.save()
        paths.append(p)
    return paths


def expected() -> dict:
    return {c["file"]: {"fields": c["expected"], "payments": c["payments"], "options": c["options"]} for c in CONTRACTS}


if __name__ == "__main__":
    write(Path(sys.argv[1]))
    (Path(__file__).parent / "expected.json").write_text(json.dumps(expected(), indent=2) + "\n")
