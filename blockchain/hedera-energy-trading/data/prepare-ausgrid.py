"""
Prepare the Ausgrid "Solar home electricity data" for the live meter replay.

Input : "Solar home 2012-2013.csv" from the Ausgrid dataset
        (300 homes with rooftop solar, Sydney area, 1 Jul 2012 - 30 Jun 2013,
        one row per home, per day and per channel, 48 half-hour columns in kWh).
        Channels: GC = general consumption, CL = controlled load (hot water,
        some homes only), GG = gross solar generation.
Output: ausgrid-sites.json next to this script: a few selected homes, each with
        17,520 half-hour values of production and consumption (GC + CL) in Wh.

Usage : python prepare-ausgrid.py "path/to/Solar home 2012-2013.csv"

Source: Ausgrid, Solar home electricity data, CC BY 3.0 AU. Ausgrid no longer
hosts the files; an archive copy is at https://pierreh.eu/downloads/Ausgrid_solar_home_data.zip
"""

import json
import sys
from pathlib import Path

import pandas as pd

# Homes chosen to give the market sellers, balanced sites and buyers.
# All have a full year of data (365 days).
SITES = [157, 75, 24, 273, 83, 153, 92, 6, 293, 96]
START = "2012-07-01"
DAYS = 365


def profile(gen, cons):
    ratio = gen / cons if cons else 0
    if ratio >= 1.2:
        return "Big producer"
    if ratio >= 0.95:
        return "Producer"
    if ratio >= 0.6:
        return "Balanced"
    if cons > 10000:
        return "Heavy consumer"
    return "Consumer"


def main(csv_path):
    df = pd.read_csv(csv_path, skiprows=1)
    half = list(df.columns[5:53])  # "0:30" ... "0:00": the 48 half-hours of the day
    df["day"] = pd.to_datetime(df["date"], format="%d/%m/%Y")
    days = pd.date_range(START, periods=DAYS, freq="D")

    sites = []
    for customer in SITES:
        rows = df[df["Customer"] == customer]
        if rows.empty:
            raise SystemExit(f"Customer {customer} not found")

        def channel(code):
            part = rows[rows["Consumption Category"] == code].set_index("day")[half]
            return part.reindex(days).fillna(0.0)

        gen = channel("GG")
        cons = channel("GC") + channel("CL")
        missing = rows[rows["Consumption Category"] == "GG"]["day"].nunique()
        if missing != DAYS:
            raise SystemExit(f"Customer {customer} has {missing} days, expected {DAYS}")

        gen_wh = [int(round(v * 1000)) for v in gen.to_numpy().ravel()]
        cons_wh = [int(round(v * 1000)) for v in cons.to_numpy().ravel()]
        year_gen = sum(gen_wh) / 1000
        year_cons = sum(cons_wh) / 1000
        capacity = float(rows["Generator Capacity"].iloc[0])

        sites.append({
            "id": str(customer),
            "postcode": str(rows["Postcode"].iloc[0]),
            "capacityKw": capacity,
            "profile": profile(year_gen, year_cons),
            "yearGenKwh": round(year_gen),
            "yearConsKwh": round(year_cons),
            "gen": gen_wh,
            "cons": cons_wh,
        })
        print(f"site {customer:>3}: {capacity:>4} kW solar, {year_gen:>6.0f} kWh produced, "
              f"{year_cons:>6.0f} kWh consumed per year -> {sites[-1]['profile']}")

    out = {
        "source": "Ausgrid, Solar home electricity data (2012-2013), CC BY 3.0 AU",
        "sourceUrl": "https://data.gov.au/data/dataset/nsw-solar-home-electricty-data",
        "start": START,
        "stepMinutes": 30,
        "steps": DAYS * 48,
        "unit": "Wh per half-hour",
        "sites": sites,
    }
    target = Path(__file__).with_name("ausgrid-sites.json")
    target.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {target} ({target.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(sys.argv[1])
