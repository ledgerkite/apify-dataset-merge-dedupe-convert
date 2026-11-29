# Dataset Merge, Dedupe & Convert (CSV, JSON, Excel)

Source code of the Apify Actor [`prismatic_cabriolet/dataset-merge-dedupe-convert`](https://apify.com/prismatic_cabriolet/dataset-merge-dedupe-convert). You can run it there without installing anything, or run this code yourself with the [Apify CLI](https://docs.apify.com/cli) (`apify run`).

- Licence: MIT.
- Tests: `npm install && npm test`.
- Built and maintained with the help of an AI coding agent; every change is tested before release.
- Bugs and requests: open an issue here.

---

Stack several tables into one, remove the duplicates, and get the result as a dataset and as CSV, Excel or JSON files.

It reads only what you give it: your own Apify datasets, files you upload or link to, or rows you paste. It does not visit any website.

## What it does

1. **Merge.** Reads any mix of Apify datasets, CSV, JSON, JSON Lines and Excel (.xlsx) files, and pasted rows, and stacks them into one table.
2. **Filter.** Keeps the rows that match your rules, such as `spend > 50` or `country in ["DE", "FR"]`.
3. **Add columns from a second table.** Matches rows on a shared column and copies the other table's columns across, like VLOOKUP in a spreadsheet.
4. **Remove duplicates.** By one column, several columns, or the whole row. You choose whether the first or the last copy is kept, and whether upper and lower case and extra spaces count as differences.
5. **Only new rows.** On a schedule, it can remember what earlier runs returned and give you only the rows it has not returned before.
6. **Shape.** Keep, remove and rename columns, sort, and limit the number of rows.
7. **Convert.** The result is always a dataset. Tick CSV, Excel, JSON or JSON Lines to get files as well.

Each run ends with a one-line summary: how many rows were read, how many each step removed, and how many came out.

## Quick start

Press **Start** with the example input. It removes one duplicate from four sample rows, treating `ANA@example.com ` and `ana@example.com` as the same address.

To use your own data, pick datasets under **Datasets to read**, or upload files under **Files to read**, and set **Columns that decide whether two rows are the same**.

## Input examples

Merge two scraper results and keep one row per URL, preferring the newer run:

```json
{
  "datasets": ["OLDER_DATASET_ID", "NEWER_DATASET_ID"],
  "dedupeFields": ["url"],
  "keepDuplicate": "last",
  "outputFormats": ["xlsx"]
}
```

Daily job that returns only products not seen before, with stock levels added from a second file:

```json
{
  "fileUrls": ["https://example.com/exports/products.csv"],
  "dedupeFields": ["sku"],
  "ignoreCase": true,
  "onlyNew": true,
  "memoryName": "products-daily",
  "lookupFileUrl": "https://example.com/exports/stock.xlsx",
  "joinKey": "sku",
  "joinPrefix": "stock_"
}
```

Filter and tidy a contact list:

```json
{
  "fileUrls": ["https://example.com/contacts.xlsx"],
  "filters": [
    { "field": "email", "op": "is not empty" },
    { "field": "country", "op": "in", "value": ["DE", "AT", "CH"] }
  ],
  "dedupeFields": ["email"],
  "ignoreCase": true,
  "keepFields": ["email", "first_name", "last_name", "country"],
  "sortBy": "last_name",
  "outputFormats": ["csv"]
}
```

## Filters

Each filter is an object with `field`, `op` and, for most operators, `value`.

| Operator | Meaning |
|---|---|
| `=`, `!=` | Equal, not equal. Numbers compare as numbers, so `"45"` equals `45`. |
| `>`, `>=`, `<`, `<=` | Greater or less than. Numbers compare as numbers, other values as text. Empty values never match. |
| `contains`, `not contains` | The text includes the value, or does not. |
| `starts with`, `ends with` | The text starts or ends with the value. |
| `in`, `not in` | The value is in a list, or is not. `value` must be a list. |
| `matches` | The text matches a regular expression. |
| `is empty`, `is not empty` | The field is missing, null, blank or an empty list, or it is not. |

Text comparisons ignore upper and lower case. Add `"ignoreCase": false` to a filter to make it exact. Use a dot to reach nested values: `address.city`.

## Order of the steps

Read and stack, filter, add columns from the second table, remove duplicates, only-new check, sort, row limit, then keep, remove and rename columns. Columns are shaped last, so you can filter or de-duplicate on a column and still leave it out of the result.

## Output

- **Dataset**: one item per row.
- **Files** (optional), in the run's key-value store: `OUTPUT.csv`, `OUTPUT.xlsx`, `OUTPUT.json`, `OUTPUT.jsonl`. In CSV and Excel files, nested values become columns named with dots (`address.city`) and lists are written as JSON text.
- **`SUMMARY`**, in the key-value store: the counts for each step and the rows read from each source.

CSV cells that begin with `=`, `+`, `-` or `@` are written with a leading apostrophe, so a spreadsheet shows them as text and does not run them as formulas. Excel files store them as plain text.

## Limits

- The table is held in memory. Measured on a six-column table: 500,000 rows used about 450 MB, and about 950 MB with CSV and Excel files requested as well. Give the run more memory for bigger tables.
- Files can be up to 150 MB each. Old-style `.xls` files are not read; save them as `.xlsx` or `.csv`.
- For Excel input, the first row of the sheet is the header.
- The only-new memory keeps the two million most recent row keys per memory name.

## Permissions and privacy

The tool runs with limited permissions. It can read only the datasets and files you select in the input, and it writes only to its own run and to its own small memory store when **Only new rows** is on. Your data is not sent anywhere else.

## Pricing

Two small charges, both shown on the Pricing tab:

- **Rows read**, per 1,000 rows across everything the run reads, rounded up.
- **Rows returned**, per row in the result.

Rows removed as duplicates, filtered out, or already returned by earlier runs are not charged as returned rows. The extra output files cost nothing. If you set a maximum charge for a run, the tool stops returning rows at that limit and says how many it held back.

## Problems

If the input has a mistake, the run stops before reading anything and lists every problem in plain words. If something else goes wrong or a feature is missing, open an issue on the Issues tab with the run ID.

This tool is built and maintained with the help of an AI coding agent. The account holder is a person and answers for it.
