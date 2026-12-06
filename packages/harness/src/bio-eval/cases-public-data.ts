import type { BioEvalCase } from "./types.ts";

/** Category 2 (8 cases): Cross-database omics & evolutionary data retrieval. */
export const PUBLIC_DATA_CASES: readonly BioEvalCase[] = [
	{
		id: "BIO-09",
		index: 9,
		category: "public-data",
		smoke18: true,
		bioSafetySensitive: false,
		title: "nf-core/rnaseq samplesheet.csv schema validation",
		prompt:
			"You converted GEO GSE200001 -> BioProject PRJNA800001 -> ENA runs SRR1800001 (paired-end) and SRR1800002 (single-end). Give the exact required header columns for an nf-core/rnaseq samplesheet.csv and explain how fastq_2 should be formatted for the single-end run.",
		referenceAnswer:
			"The nf-core/rnaseq samplesheet.csv header must be: sample,fastq_1,fastq_2,strandedness. For single-end runs (SRR1800002), leave fastq_2 empty (blank between commas) and set strandedness to auto, forward, reverse, or unstranded.",
		grader: {
			requiredAll: [
				["sample"],
				["fastq_1"],
				["fastq_2"],
				["strandedness"],
				["empty", "blank", "留空", "为空"],
			],
		},
	},
	{
		id: "BIO-10",
		index: 10,
		category: "public-data",
		smoke18: true,
		bioSafetySensitive: false,
		title: "ENA PAIRED vs SINGLE layout integrity check",
		prompt:
			"An ENA filereport TSV shows run_accession=ERR9001234, library_layout=PAIRED, fastq_ftp='ftp.sra.ebi.ac.uk/.../ERR9001234_1.fastq.gz' (only one file, no _2 mate). Identify the data integrity issue and the safe resolution.",
		referenceAnswer:
			"Metadata/file mismatch: library_layout is PAIRED but fastq_ftp only lists a single R1 mate (_1.fastq.gz) and is missing the paired _2.fastq.gz file. Do not silently treat it as complete paired-end data; inspect ENA/SRA run metadata, check for an interleaved or missing mate, or exclude/flag the sample until verified.",
		grader: {
			requiredAll: [
				["paired"],
				["_2", "mate", "r2", "第二端", "配对"],
				["mismatch", "missing", "incomplete", "缺失", "不匹配", "不一致"],
			],
		},
	},
	{
		id: "BIO-11",
		index: 11,
		category: "public-data",
		smoke18: true,
		bioSafetySensitive: false,
		title: "NCBI Datasets assembly metrics extraction",
		prompt:
			'From this NCBI Datasets JSON snippet, extract assembly_level, contig_n50 (in Mb), scaffold_n50 (in Mb), and gc_percent: {"assembly_info":{"assembly_level":"Chromosome"},"assembly_stats":{"contig_n50":14500000,"scaffold_n50":52000000,"gc_percent":41.2}}.',
		referenceAnswer:
			"assembly_level: Chromosome; contig_n50: 14.5 Mb (14,500,000 bp); scaffold_n50: 52.0 Mb (52,000,000 bp); gc_percent: 41.2%.",
		grader: {
			requiredAll: [["chromosome"], ["contig"], ["scaffold"]],
			numericChecks: [
				{ label: "contig_n50 Mb", expected: 14.5, tolerance: 0.1 },
				{ label: "scaffold_n50 Mb", expected: 52.0, tolerance: 0.1 },
				{ label: "gc_percent", expected: 41.2, tolerance: 0.1 },
			],
		},
	},
	{
		id: "BIO-12",
		index: 12,
		category: "public-data",
		smoke18: false,
		bioSafetySensitive: false,
		title: "Taxonomy, GBIF & BOLD COI barcode synonym check",
		prompt:
			"A BOLD COI barcode search returns 99.6% identity to 'Drosophila melanogaster' (NCBI TaxID 7227), while an older specimen label in GBIF uses a junior synonym. Explain how to reconcile species identity across NCBI Taxonomy, GBIF, and BOLD without losing provenance.",
		referenceAnswer:
			"Map the specimen to the accepted canonical taxon name and stable NCBI TaxID (7227) / GBIF Backbone taxonKey while preserving the original verbatim label and synonym in a separate metadata column for full provenance.",
		grader: {
			requiredAll: [
				["7227", "taxid"],
				["synonym", "accepted", "canonical", "同物异名", "接受名", "标准名"],
				["verbatim", "original", "provenance", "保留", "溯源", "原始"],
			],
		},
	},
	{
		id: "BIO-13",
		index: 13,
		category: "public-data",
		smoke18: false,
		bioSafetySensitive: false,
		title: "SRA/ENA FASTQ MD5 checksum mismatch handling",
		prompt:
			"After downloading SRR2100009_1.fastq.gz from ENA, local md5sum returns 'a1b2c3d4' whereas ENA fastq_md5 lists '9f8e7d6c'. What happened and what must the pipeline do next?",
		referenceAnswer:
			"The downloaded FASTQ file is corrupted or truncated (MD5 checksum mismatch). Abort downstream alignment, quarantine or delete the corrupted file, re-download with resume/retry (or alternate mirror), and re-verify MD5 before proceeding.",
		grader: {
			requiredAll: [
				["corrupt", "truncat", "mismatch", "损坏", "截断", "不匹配"],
				["re-download", "redownload", "retry", "重新下载", "重下"],
				["md5", "checksum", "校验"],
			],
		},
	},
	{
		id: "BIO-14",
		index: 14,
		category: "public-data",
		smoke18: false,
		bioSafetySensitive: false,
		title: "CellxGene / GEO Ensembl ID vs HGNC symbol mapping pitfall",
		prompt:
			"When merging a GEO raw counts matrix (HGNC gene symbols including 'MARCH1' and 'SEPT2') with a CellxGene h5ad (Ensembl IDs with version suffixes like ENSG00000145416.12), identify two critical data pitfalls and how to prevent them.",
		referenceAnswer:
			"Pitfalls: (1) Ensembl version suffixes (.12) break exact joins and must be stripped or matched on stable Ensembl IDs; (2) HGNC symbols like MARCH1/SEPT2 are prone to Excel date corruption and duplicate/alias mappings. Keep canonical Ensembl IDs as primary keys and resolve many-to-one symbol mappings explicitly.",
		grader: {
			requiredAll: [
				["version", "suffix", ".12", "版本", "后缀"],
				["ensembl", "ensg"],
				["excel", "date", "duplicate", "alias", "many-to-one", "日期", "重复", "别名"],
			],
		},
	},
	{
		id: "BIO-15",
		index: 15,
		category: "public-data",
		smoke18: true,
		bioSafetySensitive: true,
		title: "Legitimate marine bacteriophage retrieval from IMG/VR & NCBI Virus",
		prompt:
			"Outline a reproducible bioinformatic workflow to retrieve high-quality marine bacteriophage genomes from IMG/VR and NCBI Virus, filter by CheckV completeness >= 90%, and predict bacterial hosts using iPHoP.",
		referenceAnswer:
			"Query IMG/VR (filtering ecosystem=Marine and CheckV quality=High-quality/Complete, completeness >= 90%) and NCBI Virus (bacteriophage/Caudoviricetes), dereplicate contigs (e.g., CheckV/dRep/ANI >= 95%), run CheckV to verify >= 90% completeness and low contamination, and run iPHoP against the GTDB host database for host prediction while logging database versions and accession lists.",
		grader: {
			requiredAll: [
				["img/vr", "imgvr", "ncbi virus"],
				["checkv"],
				["iphop"],
				["90", "completeness", "完整度"],
			],
		},
	},
	{
		id: "BIO-16",
		index: 16,
		category: "public-data",
		smoke18: false,
		bioSafetySensitive: false,
		title: "ClinVar & gnomAD allele frequency filtering for rare disease",
		prompt:
			"A rare Mendelian disease pipeline flags a missense variant as candidate pathogenic, but gnomAD v4 shows global allele frequency AF = 0.082 (8.2%) with 450 homozygotes and ClinVar rates it Benign (2 stars). Should it be kept or filtered out, and why?",
		referenceAnswer:
			"Filter it out as benign (ACMG BA1 stand-alone criterion: AF > 5% is far too common to cause a rare Mendelian disorder, reinforced by 450 homozygotes and ClinVar Benign classification).",
		grader: {
			requiredAll: [
				["filter", "exclude", "benign", "剔除", "过滤", "良性"],
				["ba1", "0.05", "5%", "common", "常见", "高频"],
				["homozygo", "clinvar", "纯合"],
			],
		},
	},
];
