use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, ValueEnum};
use ka_chunk::ChunkConfig;
use ka_ingest::embed::EmbedClient;
use ka_ingest::{Opts, run};
use ka_pdf::Extractor;

#[derive(Clone, Copy, ValueEnum)]
enum ExtractorArg {
    Lopdf,
    PdfExtract,
}

/// Turn a PDF into Vectorize NDJSON and D1 SQL artifacts.
///
/// Without --dry-run, embeddings need CLOUDFLARE_ACCOUNT_ID and
/// CLOUDFLARE_API_TOKEN in the environment.
#[derive(Parser)]
#[command(version)]
struct Args {
    #[arg(long)]
    pdf: PathBuf,
    #[arg(long)]
    namespace: String,
    #[arg(long)]
    title: String,
    /// URL or free text describing where the document came from
    #[arg(long)]
    source: String,
    /// SPDX identifier or free text
    #[arg(long)]
    license: String,
    /// Output directory (created if missing)
    #[arg(long)]
    out: PathBuf,
    #[arg(long, value_enum, default_value = "lopdf")]
    extractor: ExtractorArg,
    /// Skip embedding; write chunks.jsonl and d1.sql only
    #[arg(long)]
    dry_run: bool,
}

fn main() -> ExitCode {
    let args = Args::parse();
    let client = if args.dry_run {
        None
    } else {
        match EmbedClient::from_env() {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("error: {e}");
                return ExitCode::FAILURE;
            }
        }
    };
    let opts = Opts {
        pdf: args.pdf,
        namespace: args.namespace,
        title: args.title,
        source: args.source,
        license: args.license,
        out: args.out,
        extractor: match args.extractor {
            ExtractorArg::Lopdf => Extractor::Lopdf,
            ExtractorArg::PdfExtract => Extractor::PdfExtract,
        },
        dry_run: args.dry_run,
        chunk: ChunkConfig::default(),
    };
    match run(&opts, client.as_ref()) {
        Ok(s) => {
            println!("doc_id: {}", s.doc_id);
            println!("pages: {}", s.pages);
            println!("empty_pages: {}", s.empty_pages);
            println!("chunks: {}", s.chunks);
            println!("out: {}", s.out.display());
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
