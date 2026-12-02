# Live meter data

`ausgrid-sites.json` feeds the live meters (`meter-replay.js`): real half-hourly solar
production and consumption for 10 homes with rooftop solar in the Sydney area,
1 July 2012 to 30 June 2013 (17,520 half-hours each, in Wh).

| Home | Solar | Profile |
|---|---|---|
| 157 | 10 kW | Big producer |
| 75 | 8 kW | Big producer |
| 24, 273, 153 | 2–6 kW | Producer |
| 83 | 3 kW | Big producer |
| 92 | 1 kW | Consumer |
| 6, 293, 96 | 1–2 kW | Heavy consumer |

Consumption = general consumption (GC) + controlled load (CL, e.g. off-peak hot water).
Production = gross solar generation (GG).

## Source and licence

Ausgrid, *Solar home electricity data*, licensed under
[Creative Commons Attribution 3.0 Australia](https://creativecommons.org/licenses/by/3.0/au/).
Catalogue record: https://data.gov.au/data/dataset/nsw-solar-home-electricty-data.
Ausgrid no longer hosts the files; an archive copy is kept by Pierre Haessig:
https://pierreh.eu/downloads/Ausgrid_solar_home_data.zip

## Rebuild

```bash
python prepare-ausgrid.py "path/to/Solar home 2012-2013.csv"
```

Change the `SITES` list in the script to pick other homes.
