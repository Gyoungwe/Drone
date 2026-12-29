---
name: figure-source-curation
description: 全稿图表去冗统筹、Source Data.xlsx 逐数对齐与 FAIR 归档交付规程：规范主副图与三线表编排、零漏检交叉引用、证据图谱溯源及 BioProject/SRA 与复现包生成。
metadata:
  domain: figures-presentation
---

# Figure, Source Data & FAIR curation

Use this playbook during manuscript assembly and supplementary package preparation before calling `deliver_files`.

## Steps

1. **Curate the display deck**: Organize 4–6 Main Figures, Supplementary Figures, and Booktabs three-line tables. Demote defensive QC, negative controls, and routine sensitivity checks to Supplementary Materials so each main panel carries one clear scientific claim. Unify colorblind-safe palettes (Okabe-Ito / Viridis), font sizes, and panel labels (`a`, `b`, `c`).
2. **Enforce dual-format figures & zero dangling cross-references**: Verify every main and supplementary figure ships both an editable vector asset (`.pdf` or `.svg`) and a raster preview (`.png`). Audit every `Figure X`, `Table X`, and `Supplementary Figure/Table SX` mention in the manuscript against existing captions and files; resolve any dangling or unreferenced item.
3. **Build `Source Data.xlsx` anchored to provenance**: Export a multi-sheet `Source Data.xlsx` (one sheet per figure panel/table, or paired structured TSVs) and verify key numbers against verified evidence capsules via `provenance_graph_query`. Never leave hand-typed or unanchored p-values, sample sizes, or fold-changes in the text.
4. **Assemble FAIR Data/Code Availability & reproducibility bundle**:
   - Draft journal-ready **Data Availability** and **Code Availability** statements with accession placeholders or DOIs.
   - Generate **NCBI BioProject / BioSample / SRA** submission metadata templates (e.g., `sra_metadata.tsv`) when sequencing data are involved.
   - Package a `reproducibility/` directory containing pinned environment specs, analysis scripts, SHA-256 checksums, and one-command rerun instructions.
5. **Preflight before delivery**: Route updated analysis outputs through `review` (`result-review`) first, then call `deliver_files` and inspect its `deliveryAudit` summary to confirm zero missing vector pairs, missing `Source Data`/`reproducibility/` manifests, or dangling cross-references.

## Notes

- Keep raw data immutable; store curated tables, `Source Data.xlsx`, and `reproducibility/` in clean output folders.
- For Word/Excel formatting export, load the corresponding `docx` or `xlsx` skill when needed.
