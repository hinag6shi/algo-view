use llama_cpp_2::{
    context::params::LlamaContextParams,
    llama_backend::LlamaBackend,
    llama_batch::LlamaBatch,
    model::{params::LlamaModelParams, LlamaModel},
    sampling::LlamaSampler,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
};

#[derive(Clone, Serialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub size: String,
    pub license: String,
    pub source: String,
    pub installed: bool,
    pub resumable_bytes: u64,
}

struct Download {
    id: String,
    done: AtomicU64,
    total: AtomicU64,
    cancel: AtomicBool,
    finished: AtomicBool,
    error: std::sync::Mutex<Option<String>>,
}
#[derive(Clone, Serialize)]
pub struct DownloadInfo {
    pub id: String,
    pub done: u64,
    pub total: u64,
    pub cancelled: bool,
    pub finished: bool,
    pub error: Option<String>,
}

#[derive(Clone)]
pub struct ModelManager {
    root: Arc<Mutex<PathBuf>>,
    active: Arc<std::sync::Mutex<Option<Arc<Download>>>>,
    selected: Arc<std::sync::Mutex<Option<String>>>,
}

impl ModelManager {
    pub fn new(root: PathBuf) -> Self {
        let _ = fs::create_dir_all(&root);
        Self {
            root: Arc::new(Mutex::new(root)),
            active: Arc::default(),
            selected: Arc::default(),
        }
    }
    fn root_path(&self) -> Result<PathBuf, String> {
        self.root
            .lock()
            .map(|root| root.clone())
            .map_err(|_| "Ошибка пути моделей".into())
    }
    pub fn model_directory(&self) -> Result<String, String> {
        Ok(self.root_path()?.to_string_lossy().into_owned())
    }
    pub fn set_model_directory(&self, path: String) -> Result<String, String> {
        if self
            .active
            .lock()
            .map_err(|_| "Ошибка загрузчика")?
            .as_ref()
            .is_some_and(|d| !d.finished.load(Ordering::Relaxed))
        {
            return Err("Сначала дождитесь или приостановите загрузку модели".into());
        }
        let path = fs::canonicalize(path).map_err(|e| format!("Не удалось открыть папку: {e}"))?;
        if !path.is_dir() {
            return Err("Нужно выбрать папку".into());
        }
        *self.root.lock().map_err(|_| "Ошибка пути моделей")? = path.clone();
        Ok(path.to_string_lossy().into_owned())
    }
    pub fn catalog(&self) -> Vec<ModelInfo> {
        let root = self.root_path().unwrap_or_default();
        [
      ("qwen35-08-q4", "Qwen3.5 0.8B · Q4_0", "≈563 MiB", "Apache-2.0", "https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_0.gguf"),
      ("qwen38-distill-2b-q4", "Qwen3.8 Distill 2B · Q4_K_M", "≈1.31 GiB", "Apache-2.0 · community distill", "https://huggingface.co/empero-ai/Qwen3.8-2B-Distill-GGUF/resolve/main/Qwen3.8-2B-Q4_K_M.gguf")
        ].into_iter().map(|(id,name,size,license,_)| { let dest=self.destination(id).ok(); let installed=dest.as_ref().is_some_and(|p|p.is_file()); let resumable_bytes=dest.as_ref().and_then(|p|fs::metadata(p.with_extension("gguf.part")).ok()).map_or(0,|m|m.len()); ModelInfo { id:id.into(), name:name.into(), size:size.into(), license:license.into(), source: if id.starts_with("qwen35") {"ggml-org/Qwen3.5-0.8B-GGUF"} else {"empero-ai/Qwen3.8-2B-Distill-GGUF"}.into(), installed, resumable_bytes } }).chain(fs::read_dir(&root).into_iter().flatten().flatten().filter_map(|entry|{let path=entry.path();if path.extension()?.to_str()?!="gguf"{return None}let id=path.file_stem()?.to_string_lossy().into_owned();if ["qwen35-08-q4","qwen38-distill-2b-q4","Qwen3.5-0.8B-Q4_0","Qwen3.8-2B-Q4_K_M"].contains(&id.as_str()){return None}let size=entry.metadata().ok()?.len()/1024/1024;Some(ModelInfo{id:id.clone(),name:id,size:format!("{size} MiB"),license:"По лицензии исходной модели".into(),source:"Импортированная модель".into(),installed:true,resumable_bytes:0})})).collect()
    }
    fn destination(&self, id: &str) -> Result<PathBuf, String> {
        let name = match id {
            "qwen35-08-q4" => "Qwen3.5-0.8B-Q4_0.gguf",
            "qwen38-distill-2b-q4" => "Qwen3.8-2B-Q4_K_M.gguf",
            _ => return Err("Неизвестная модель".into()),
        };
        Ok(self
            .root_path()?
            .join(format!("{id}.gguf"))
            .with_file_name(name))
    }
    pub fn start_download(&self, id: String) -> Result<(), String> {
        let dest = self.destination(&id)?;
        if dest.exists() {
            return Err("Модель уже установлена".into());
        }
        let url = match id.as_str() { "qwen35-08-q4" => "https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_0.gguf", "qwen38-distill-2b-q4" => "https://huggingface.co/empero-ai/Qwen3.8-2B-Distill-GGUF/resolve/main/Qwen3.8-2B-Q4_K_M.gguf", _ => unreachable!() };
        let mut active = self
            .active
            .lock()
            .map_err(|_| "Ошибка блокировки загрузки")?;
        if active
            .as_ref()
            .is_some_and(|item| !item.finished.load(Ordering::Relaxed))
        {
            return Err("Уже выполняется загрузка модели".into());
        }
        *active = None;
        let state = Arc::new(Download {
            id,
            done: AtomicU64::new(
                fs::metadata(dest.with_extension("gguf.part")).map_or(0, |m| m.len()),
            ),
            total: AtomicU64::new(0),
            cancel: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            error: std::sync::Mutex::new(None),
        });
        *active = Some(state.clone());
        drop(active);
        thread::spawn(move || {
            let tmp = dest.with_extension("gguf.part");
            let result = (|| -> Result<(), String> {
                let offset = state.done.load(Ordering::Relaxed);
                let client = reqwest::blocking::Client::new();
                let mut request = client.get(url);
                if offset > 0 {
                    request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
                }
                let response = request
                    .send()
                    .map_err(|e| e.to_string())?
                    .error_for_status()
                    .map_err(|e| e.to_string())?;
                let resumed =
                    offset > 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
                let total = response
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.rsplit('/').next())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or_else(|| {
                        response.content_length().unwrap_or(0) + if resumed { offset } else { 0 }
                    });
                state.total.store(total, Ordering::Relaxed);
                let mut reader = response;
                let mut file = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .append(resumed)
                    .truncate(!resumed)
                    .open(&tmp)
                    .map_err(|e| e.to_string())?;
                if !resumed {
                    state.done.store(0, Ordering::Relaxed);
                }
                let mut buf = [0u8; 128 * 1024];
                loop {
                    if state.cancel.load(Ordering::Relaxed) {
                        return Ok(());
                    }
                    let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    state.done.fetch_add(n as u64, Ordering::Relaxed);
                }
                file.sync_all().map_err(|e| e.to_string())?;
                file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
                let mut magic = [0u8; 4];
                file.read_exact(&mut magic).map_err(|e| e.to_string())?;
                if &magic != b"GGUF" {
                    let _ = fs::remove_file(&tmp);
                    return Err("Скачанный файл не является GGUF-моделью".into());
                }
                drop(file);
                if state.cancel.load(Ordering::Relaxed) {
                    return Ok(());
                }
                fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
                Ok(())
            })();
            if let Err(e) = result {
                if let Ok(mut err) = state.error.lock() {
                    *err = Some(e);
                }
            }
            state.finished.store(true, Ordering::Relaxed);
        });
        Ok(())
    }
    pub fn download_status(&self) -> Option<DownloadInfo> {
        let mut active = self.active.lock().ok()?;
        let state = active.as_ref()?.clone();
        let info = DownloadInfo {
            id: state.id.clone(),
            done: state.done.load(Ordering::Relaxed),
            total: state.total.load(Ordering::Relaxed),
            cancelled: state.cancel.load(Ordering::Relaxed),
            finished: state.finished.load(Ordering::Relaxed),
            error: state.error.lock().ok().and_then(|e| e.clone()),
        };
        if info.finished {
            *active = None;
        }
        Some(info)
    }
    pub fn cancel_download(&self) {
        if let Ok(a) = self.active.lock() {
            if let Some(s) = a.as_ref() {
                s.cancel.store(true, Ordering::Relaxed);
            }
        }
    }
    pub fn import(&self, source: String) -> Result<ModelInfo, String> {
        let path = Path::new(&source);
        if path.extension().and_then(|e| e.to_str()) != Some("gguf") {
            return Err("Нужен файл .gguf".into());
        }
        let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
        let mut magic = [0u8; 4];
        file.read_exact(&mut magic).map_err(|e| e.to_string())?;
        if &magic != b"GGUF" {
            return Err("Файл не содержит корректный GGUF заголовок".into());
        }
        let name = path.file_name().ok_or("Некорректный путь")?;
        let target = self.root_path()?.join(name);
        if target.exists() {
            return Err("Модель с таким именем уже установлена".into());
        }
        let staged = target.with_extension("import.part");
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staged)
            .map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        let result = std::io::copy(&mut file, &mut output).and_then(|_| output.sync_all());
        drop(output);
        let result = result.and_then(|_| fs::rename(&staged, &target));
        if let Err(error) = result {
            let _ = fs::remove_file(staged);
            return Err(error.to_string());
        }
        Ok(ModelInfo {
            id: target.file_stem().unwrap().to_string_lossy().into_owned(),
            name: name.to_string_lossy().into_owned(),
            size: format!(
                "{} MiB",
                fs::metadata(&target).map_err(|e| e.to_string())?.len() / 1024 / 1024
            ),
            license: "По лицензии исходной модели".into(),
            source: "Импортированная модель".into(),
            installed: true,
            resumable_bytes: 0,
        })
    }
    pub fn remove(&self, id: String) -> Result<(), String> {
        let path = if let Ok(p) = self.destination(&id) {
            p
        } else {
            let safe = Path::new(&id);
            if safe.components().count() != 1 || safe.file_name().is_none() {
                return Err("Некорректный идентификатор".into());
            }
            self.root_path()?.join(format!("{id}.gguf"))
        };
        if !path.starts_with(self.root_path()?) {
            return Err("Некорректный путь".into());
        }
        fs::remove_file(path).map_err(|e| e.to_string())
    }
    pub fn remove_partial(&self, id: String) -> Result<(), String> {
        let path = self.destination(&id)?.with_extension("gguf.part");
        if self
            .active
            .lock()
            .map_err(|_| "Ошибка загрузчика")?
            .as_ref()
            .is_some_and(|d| d.id == id && !d.finished.load(Ordering::Relaxed))
        {
            return Err("Сначала приостановите загрузку".into());
        }
        fs::remove_file(path).map_err(|e| e.to_string())
    }
    pub fn set_selected(&self, id: Option<String>) -> Result<(), String> {
        if let Some(v) = id.as_ref() {
            let p = self.destination(v).or_else(|_| {
                if Path::new(v).components().count() == 1 {
                    Ok::<PathBuf, String>(self.root_path()?.join(format!("{v}.gguf")))
                } else {
                    Err("Некорректная модель".into())
                }
            })?;
            if !p.is_file() {
                return Err("Файл модели отсутствует".into());
            }
        }
        *self.selected.lock().map_err(|_| "Ошибка настроек модели")? = id;
        Ok(())
    }
    pub fn selected_path(&self) -> Option<PathBuf> {
        let id = self.selected.lock().ok()?.clone()?;
        self.destination(&id)
            .ok()
            .filter(|p| p.is_file())
            .or_else(|| {
                if Path::new(&id).components().count() == 1 {
                    let p = self.root_path().ok()?.join(format!("{id}.gguf"));
                    p.is_file().then_some(p)
                } else {
                    None
                }
            })
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Recognition {
    pub algorithm: String,
    pub variant: String,
    pub data_structure: String,
    pub visualization: String,
    pub alternatives: Vec<String>,
}

static MODEL_CACHE: OnceLock<
    Mutex<
        Option<(
            PathBuf,
            LlamaModel,
            LlamaBackend,
            Option<(String, Recognition)>,
        )>,
    >,
> = OnceLock::new();

pub fn unload_model() {
    if let Some(cache) = MODEL_CACHE.get() {
        if let Ok(mut loaded) = cache.lock() {
            *loaded = None;
        }
    }
}

pub fn analyze(path: &Path, language: &str, source: &str) -> Result<Recognition, String> {
    let cache = MODEL_CACHE.get_or_init(|| Mutex::new(None));
    let mut loaded = cache
        .lock()
        .map_err(|_| "Блокировка локальной модели повреждена")?;
    if loaded
        .as_ref()
        .is_none_or(|(loaded_path, ..)| loaded_path != path)
    {
        *loaded = None;
        let mut backend = LlamaBackend::init().map_err(|e| e.to_string())?;
        backend.void_logs();
        let model = LlamaModel::load_from_file(&backend, path, &LlamaModelParams::default())
            .map_err(|e| e.to_string())?;
        *loaded = Some((path.to_path_buf(), model, backend, None));
    }
    let (_, model, backend, last) = loaded.as_mut().expect("model initialized above");
    let mut code = format!(
        "{language}\n{}",
        source.chars().take(1600).collect::<String>()
    );
    let cache_key = code.clone();
    if let Some((key, result)) = last.as_ref() {
        if key == &code {
            return Ok(result.clone());
        }
    }
    let tokens = loop {
        let prompt=format!("<|im_start|>system\nClassify code. Return JSON [algorithm name,variant,structure,view,alternative], e.g. [\"Quick Sort\",\"recursive\",\"array\",\"array\",\"call_stack\"]. FIFO=BFS, LIFO=DFS. Node.next implies linked list, left or right child implies tree. View: graph/tree/list/array/table/flowchart/call_stack. Unknown if unsure.<|im_end|>\n<|im_start|>user\n{code}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n");
        let tokens = model.vocab().tokenize(prompt.as_bytes(), true, true);
        if tokens.len() <= 896 {
            break tokens;
        }
        if code.is_empty() {
            return Err("Исходный код слишком велик для контекста модели".into());
        }
        let keep = code.chars().count().saturating_sub(256);
        code = code.chars().take(keep).collect();
    };
    #[cfg(test)]
    INPUT.fetch_add(tokens.len() as u64, Ordering::Relaxed);
    let ctx = model
        .new_context(
            backend,
            LlamaContextParams::default()
                .with_n_ctx(std::num::NonZeroU32::new(1024))
                .with_n_batch(256),
        )
        .map_err(|e| e.to_string())?;
    let mut batch = LlamaBatch::new(256, 1);
    let mut ctx = ctx;
    for (chunk_index, chunk) in tokens.chunks(256).enumerate() {
        batch.clear();
        for (offset, token) in chunk.iter().enumerate() {
            let position = chunk_index * 256 + offset;
            batch
                .add(*token, position as i32, &[0], position + 1 == tokens.len())
                .map_err(|e| format!("{e:?}"))?;
        }
        ctx.decode(&mut batch).map_err(|e| format!("{e:?}"))?;
    }
    let grammar = r#"root ::= "[" str "," " "? str "," " "? str "," " "? view "," " "? view "]"
str ::= ["] [A-Za-z] [^"\\\n]{0,63} ["]
view ::= ["] ("graph" | "tree" | "list" | "array" | "table" | "flowchart" | "call_stack") ["]
"#;
    let mut sampler = LlamaSampler::chain_simple([
        LlamaSampler::grammar(model, grammar, "root").map_err(|e| e.to_string())?,
        LlamaSampler::greedy(),
    ]);
    let mut output = String::new();
    let vocab = model.vocab();
    for pos in tokens.len()..tokens.len() + 120 {
        let mut data = ctx.token_data_array();
        data.apply_sampler(&mut sampler);
        let token = data.selected_token().ok_or("Не получен токен")?;
        if token == vocab.eos() {
            break;
        }
        sampler.accept(token);
        #[cfg(test)]
        GENERATED.fetch_add(1, Ordering::Relaxed);
        output.push_str(&String::from_utf8_lossy(
            &vocab.token_to_piece(token, true, None),
        ));
        batch.clear();
        batch
            .add(token, pos as i32, &[0], true)
            .map_err(|e| format!("{e:?}"))?;
        ctx.decode(&mut batch).map_err(|e| format!("{e:?}"))?;
        if output.ends_with(']') {
            if let Ok([algorithm, variant, data_structure, visualization, alt]) =
                serde_json::from_str::<[String; 5]>(&output)
            {
                let result = Recognition {
                    algorithm,
                    variant,
                    data_structure,
                    visualization: visualization.clone(),
                    alternatives: if alt == visualization {
                        vec![]
                    } else {
                        vec![alt]
                    },
                };
                *last = Some((cache_key, result.clone()));
                return Ok(result);
            }
        }
    }
    Err("Модель не завершила классификацию".into())
}

#[cfg(test)]
static INPUT: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
static GENERATED: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
mod evaluation {
    use super::*;

    #[test]
    #[ignore = "requires ALGO_VIEW_TEST_GGUF pointing at a local Q4 GGUF model"]
    fn evaluate_algorithm_families_across_source_variants() {
        let path = PathBuf::from(std::env::var("ALGO_VIEW_TEST_GGUF").expect("set model path"));
        let cases=[
            ("DFS", "python", "def dfs(g, v, seen):\n seen.add(v)\n for n in g[v]:\n  if n not in seen: dfs(g,n,seen)"),
            ("DFS", "python", "def walk(g,s):\n seen={s}; stack=[s]\n while stack:\n  v=stack.pop()\n  for n in g[v]:\n   if n not in seen: seen.add(n); stack.append(n)"),
            ("BFS", "python", "from collections import deque\ndef bfs(g,s):\n q=deque([s]); seen={s}\n while q:\n  v=q.popleft()\n  for n in g[v]:\n   if n not in seen: seen.add(n); q.append(n)"),
            ("BFS", "cpp", "void bfs(Graph& g,int s){ std::queue<int> q; q.push(s); while(!q.empty()){int v=q.front();q.pop();for(int n:g[v])if(!seen[n]){seen[n]=1;q.push(n);}}}"),
            ("sort", "python", "def bubble(a):\n for i in range(len(a)):\n  for j in range(len(a)-i-1):\n   if a[j]>a[j+1]: a[j],a[j+1]=a[j+1],a[j]"),
            ("sort", "cpp", "void selection_sort(vector<int>& a){for(int i=0;i<a.size();++i){int m=i;for(int j=i+1;j<a.size();++j)if(a[j]<a[m])m=j;swap(a[i],a[m]);}}"),
            ("sort", "rust", "fn merge_sort(a: &mut [i32]) { if a.len()<2{return;} let m=a.len()/2; merge_sort(&mut a[..m]); merge_sort(&mut a[m..]); }"),
            ("recursion", "python", "def factorial(n):\n if n<=1:return 1\n return n*factorial(n-1)"),
            ("tree", "rust", "struct Node { left: Option<Box<Node>>, right: Option<Box<Node>> }\nfn height(n:&Node)->usize { 1+height(n.left.as_ref().unwrap()) }"),
            ("tree", "python", "class Node:\n def __init__(self,v): self.value=v; self.left=None; self.right=None\ndef inorder(n):\n if n: inorder(n.left); visit(n.value); inorder(n.right)"),
            ("list", "cpp", "struct Node { int value; Node* next; }; void walk(Node* head){while(head){print(head->value);head=head->next;}}"),
            ("list", "rust", "struct Node { value:i32, next:Option<Box<Node>> }\nfn walk(mut n:Option<Box<Node>>) { while let Some(v)=n { print(v.value); n=v.next; } }"),
        ];
        let start = std::time::Instant::now();
        let mut correct = 0;
        for (expected, language, source) in cases {
            let result = if std::env::var_os("AV_RAW").is_none() {
                crate::syntax::classify(source, language)
            } else {
                None
            }
            .unwrap_or_else(|| analyze(&path, language, source).unwrap());
            let algorithm = result.algorithm.to_lowercase();
            let structure = result.data_structure.to_lowercase();
            let ok = match expected {
                "DFS" => {
                    algorithm.contains("dfs")
                        || (algorithm.contains("depth") && algorithm.contains("first"))
                }
                "BFS" => algorithm.contains("bfs") || algorithm.contains("breadth"),
                "sort" => algorithm.contains("sort"),
                "recursion" => algorithm.contains("factorial") || algorithm.contains("recurs"),
                "tree" => structure.contains("tree") || structure.contains("дерев"),
                _ => structure.contains("list") || structure.contains("спис"),
            };
            correct += usize::from(ok);
            println!(
                "expected={expected} algorithm={} variant={} structure={} view={}",
                result.algorithm, result.variant, result.data_structure, result.visualization
            );
        }
        println!(
            "recognition accuracy: {correct}/{} in {:?}",
            cases.len(),
            start.elapsed()
        );
        println!(
            "tokens {} {}",
            INPUT.load(Ordering::Relaxed),
            GENERATED.load(Ordering::Relaxed)
        );
        assert!(correct > 0);
    }
}

#[cfg(test)]
#[test]
#[ignore = "requires an existing GGUF via ALGO_VIEW_TEST_GGUF"]
fn imported_model_lifecycle() {
    let root = std::env::temp_dir().join(format!("algo-view-model-test-{}", std::process::id()));
    let manager = ModelManager::new(root.clone());
    let path = std::env::var("ALGO_VIEW_TEST_GGUF").unwrap();
    let model = manager.import(path.clone()).unwrap();
    assert!(manager.import(path).is_err());
    assert!(manager
        .catalog()
        .iter()
        .any(|item| item.id == model.id && item.installed));
    manager.set_selected(Some(model.id.clone())).unwrap();
    let recognition = analyze(
        &manager.selected_path().unwrap(),
        "python",
        "print(sorted([3,1,2]))",
    )
    .unwrap();
    assert!(!recognition.algorithm.is_empty());
    unload_model();
    manager.remove(model.id).unwrap();
    assert!(manager.selected_path().is_none());
    fs::remove_dir(root).unwrap();
}
