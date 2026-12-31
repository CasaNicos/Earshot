# Vehicle photo library

Put one image per vehicle in this folder. The server looks here again every 10 seconds,
so no restart is needed. Until a photo exists for a choice, the app draws the body type in
the chosen colour instead.

The folder holds 634 photos from Wikimedia Commons (one per generation of 331 models),
gathered by the scripts in `tools/photos/`. `credits.json` lists, for each file, who took
it, the licence, the source page, the colour of the vehicle in the photo and what was
changed. Keep that file in step with the photos: the app shows the credit under each photo
and the licences require it.

## File names

Lower case. Anything that is not a letter or a digit becomes `-`. Parts are joined by `_`.

The order is always year, make, model, body, colour. Make and model are required; the
others can be left out.

| File name | Shown for |
| --- | --- |
| `2021_toyota_tacoma_truck_silver.jpg` | silver 2021 Toyota Tacoma, body Truck |
| `2016-2023_toyota_tacoma_silver.jpg` | silver Toyota Tacoma of any year from 2016 to 2023 |
| `2021_honda_civic.jpg` | any 2021 Honda Civic |
| `honda_civic_hatch_blue.jpg` | blue Honda Civic hatch of any year |
| `honda_civic.jpg` | any Honda Civic |
| `mercedes-benz_c-class_black.jpg` | any black Mercedes-Benz C-Class |

Which file wins:

1. A file whose year, or span of years, covers the driver's year. A photo for a different
   year is never shown.
2. Among those, the file naming more of the choice (body and colour, then colour, then body,
   then make and model alone). If two spans cover the year, the shorter span.
3. If no file covers the year, or the driver gave no year, a file with no year in its name,
   chosen by the same rule.

4. If the driver chose no body type and the only photos of the right years name one
   (`..._civic_sedan.jpg`), the model's usual body is shown and the app says which.

`.jpg`, `.jpeg`, `.png` and `.webp` all work.

## credits.json and masks

`credits.json` is one object keyed by file name. The app reads `author`, `licence`,
`licenceUrl`, `source`, `colour` (a catalogue colour name: what the photo shows), `changes`
and `mask`. A photo with no entry is shown with no credit and no colour note, which is right
for a licensed stock photo named with its colour.

`masks/<same name>.png` is a grey picture of the same size: white where the paint is, black
everywhere else. If `mask` is true and the driver's colour differs from `colour`, the app
multiplies the driver's colour over the paint and labels the result "Photo tinted <colour>".
Only add a mask for a white vehicle, and only after looking at the result in several colours.

Makes, models, body types and colour names must match `public/data/vehicles.json`.

## What a good photo looks like

- Front three-quarter or side view, the whole vehicle in frame
- Plain white background (the app shows the photo on a white card)
- About 800 px wide, under 150 KB

## Where photos come from

The photos here are freely licensed ones from Wikimedia Commons (public domain, CC0, CC BY,
CC BY-SA), cut out and put on white. They match the model and its years, not the colour or
trim. Photos like the ones ride-hailing apps show, in the exact colour, are licensed stock
sets sold by year, make, model and colour; they are not free to copy from the web. See the
README in the project root for the vendors found so far and for how to add more photos.
