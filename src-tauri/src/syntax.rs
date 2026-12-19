use serde::Serialize;
use tree_sitter::Node;

#[derive(Clone, Serialize)]
pub struct FlowNode {
    pub id: usize,
    pub line: usize,
    pub label: String,
    pub kind: &'static str,
}
#[derive(Clone, Serialize)]
pub struct FlowEdge {
    pub from: usize,
    pub to: usize,
    pub label: Option<&'static str>,
}
#[derive(Default, Serialize)]
pub struct Flowchart {
    pub nodes: Vec<FlowNode>,
    pub edges: Vec<FlowEdge>,
}

struct Builder<'a> {
    source: &'a str,
    nodes: Vec<FlowNode>,
    edges: Vec<FlowEdge>,
}
impl Builder<'_> {
    fn add(&mut self, node: Node<'_>, kind: &'static str, label: &'static str) -> usize {
        let id = self.nodes.len();
        let body = node
            .utf8_text(self.source.as_bytes())
            .unwrap_or("")
            .lines()
            .next()
            .unwrap_or("")
            .trim();
        let body = body.chars().take(42).collect::<String>();
        self.nodes.push(FlowNode {
            id,
            line: node.start_position().row + 1,
            label: if body.is_empty() {
                label.into()
            } else {
                format!("{label}: {body}")
            },
            kind,
        });
        id
    }
    fn edge(&mut self, from: usize, to: usize, label: Option<&'static str>) {
        self.edges.push(FlowEdge { from, to, label });
    }
    fn sequence(&mut self, nodes: Vec<Node<'_>>, next: usize) -> usize {
        let mut entry = next;
        for node in nodes.into_iter().rev() {
            entry = self.statement(node, entry);
        }
        entry
    }
    fn statement(&mut self, node: Node<'_>, next: usize) -> usize {
        let kind = node.kind();
        if kind == "else_clause" {
            if let Some(body) = named_children(node)
                .into_iter()
                .find(|child| matches!(child.kind(), "block" | "compound_statement"))
            {
                return self.statement(body, next);
            }
            return next;
        }
        if kind == "expression_statement" {
            if let Some(child) = named_children(node).into_iter().find(|child| {
                matches!(
                    child.kind(),
                    "if_expression"
                        | "for_expression"
                        | "while_expression"
                        | "loop_expression"
                        | "return_expression"
                        | "break_expression"
                        | "continue_expression"
                        | "match_expression"
                        | "switch_statement"
                )
            }) {
                return self.statement(child, next);
            }
        }
        if matches!(kind, "if_statement" | "if_expression" | "elif_clause") {
            let decision = self.add(node, "decision", "если");
            let yes = node.child_by_field_name("consequence").or_else(|| {
                named_child_kind(node, "block")
                    .or_else(|| named_child_kind(node, "block_expression"))
            });
            let alt = node.child_by_field_name("alternative");
            let yes_entry = yes.map(|n| self.statement(n, next)).unwrap_or(next);
            let no_entry = alt.map(|n| self.statement(n, next)).unwrap_or(next);
            self.edge(decision, yes_entry, Some("да"));
            self.edge(decision, no_entry, Some("нет"));
            return decision;
        }
        if matches!(kind, "switch_statement" | "match_expression") {
            let decision = self.add(node, "decision", "выбор");
            let mut arms = Vec::new();
            collect_kinds(node, &["case_statement", "match_arm"], &mut arms);
            for arm in arms {
                let arm_node = self.add(arm, "process", "вариант");
                let body = arm
                    .child_by_field_name("body")
                    .or_else(|| named_children(arm).into_iter().last());
                let body_entry = body.map(|body| self.statement(body, next)).unwrap_or(next);
                self.edge(decision, arm_node, Some("ветка"));
                self.edge(arm_node, body_entry, None);
            }
            self.edge(decision, next, Some("иначе"));
            return decision;
        }
        if matches!(
            kind,
            "while_statement"
                | "for_statement"
                | "range_based_for_statement"
                | "do_statement"
                | "while_expression"
                | "for_expression"
                | "loop_expression"
        ) {
            let decision = self.add(node, "decision", "цикл");
            let body = node.child_by_field_name("body").or_else(|| {
                named_child_kind(node, "compound_statement")
                    .or_else(|| named_child_kind(node, "block"))
            });
            let body_entry = body
                .map(|n| self.statement(n, decision))
                .unwrap_or(decision);
            self.edge(decision, body_entry, Some("да"));
            self.edge(decision, next, Some("нет"));
            return decision;
        }
        if matches!(
            kind,
            "return_statement"
                | "return_expression"
                | "break_statement"
                | "break_expression"
                | "continue_statement"
                | "continue_expression"
        ) {
            let id = self.add(node, "terminal", "завершить");
            return id;
        }
        if matches!(kind, "block" | "compound_statement" | "declaration_list") {
            let children = named_children(node)
                .into_iter()
                .filter(|child| is_statement(child.kind()))
                .collect();
            return self.sequence(children, next);
        }
        if matches!(
            kind,
            "function_definition" | "function_item" | "function_definition_item"
        ) {
            if let Some(body) = node
                .child_by_field_name("body")
                .or_else(|| named_child_kind(node, "block"))
            {
                return self.statement(body, next);
            }
            return next;
        }
        if !is_statement(kind) {
            return next;
        }
        let id = self.add(node, "process", "выполнить");
        self.edge(id, next, None);
        id
    }
}
fn named_children(node: Node<'_>) -> Vec<Node<'_>> {
    let mut c = node.walk();
    node.named_children(&mut c).collect()
}
fn named_child_kind<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    named_children(node).into_iter().find(|n| n.kind() == kind)
}
fn collect_kinds<'a>(node: Node<'a>, kinds: &[&str], out: &mut Vec<Node<'a>>) {
    if kinds.contains(&node.kind()) {
        out.push(node);
        return;
    }
    for child in named_children(node) {
        collect_kinds(child, kinds, out);
    }
}
fn is_statement(k: &str) -> bool {
    k.ends_with("_statement")
        || matches!(
            k,
            "let_declaration"
                | "expression_statement"
                | "assignment_expression"
                | "variable_declaration"
                | "local_variable_declaration"
                | "call_expression"
                | "expression"
        )
}

fn parse(source: &str, language: &str) -> Result<tree_sitter::Tree, String> {
    let mut parser = tree_sitter::Parser::new();
    let grammar = match language {
        "python" => tree_sitter_python::LANGUAGE,
        "cpp" => tree_sitter_cpp::LANGUAGE,
        "rust" => tree_sitter_rust::LANGUAGE,
        _ => return Err("Язык не поддерживается для блок-схемы".into()),
    };
    parser
        .set_language(&grammar.into())
        .map_err(|e| e.to_string())?;
    let tree = parser
        .parse(source, None)
        .ok_or("Не удалось разобрать исходный код")?;
    Ok(tree)
}

pub fn build(source: &str, language: &str) -> Result<Flowchart, String> {
    let tree = parse(source, language)?;
    let root = tree.root_node();
    let nodes = named_children(root)
        .into_iter()
        .filter(|n| {
            is_statement(n.kind()) || matches!(n.kind(), "function_definition" | "function_item")
        })
        .collect();
    let mut b = Builder {
        source,
        nodes: Vec::new(),
        edges: Vec::new(),
    };
    let end = b.nodes.len();
    b.nodes.push(FlowNode {
        id: end,
        line: source.lines().count().max(1),
        label: "Конец".into(),
        kind: "start",
    });
    let entry = b.sequence(nodes, end);
    let start = b.nodes.len();
    b.nodes.push(FlowNode {
        id: start,
        line: 1,
        label: "Начало".into(),
        kind: "start",
    });
    b.edge(start, entry, None);
    // Normalize IDs into source order for a readable vertical SVG layout.
    let mut order = (0..b.nodes.len()).collect::<Vec<_>>();
    order.sort_by_key(|i| {
        (
            if b.nodes[*i].label == "Начало" {
                0
            } else if b.nodes[*i].label == "Конец" {
                2
            } else {
                1
            },
            b.nodes[*i].line,
            *i,
        )
    });
    let remap = order
        .iter()
        .enumerate()
        .map(|(new, old)| (*old, new))
        .collect::<std::collections::HashMap<_, _>>();
    let nodes = order
        .into_iter()
        .enumerate()
        .map(|(id, old)| {
            let mut n = b.nodes[old].clone();
            n.id = id;
            n
        })
        .collect();
    let edges = b
        .edges
        .into_iter()
        .filter_map(|mut e| {
            e.from = *remap.get(&e.from)?;
            e.to = *remap.get(&e.to)?;
            (e.from != e.to || e.label == Some("да")).then_some(e)
        })
        .collect();
    Ok(Flowchart { nodes, edges })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn python_bfs_flow_has_branch_and_loop_back_edge() {
        let flow=build("def bfs(g, start):\n q=[start]\n while q:\n  v=q.pop(0)\n  if v not in seen:\n   seen.add(v)\n return seen","python").unwrap();
        assert!(flow
            .nodes
            .iter()
            .any(|n| n.kind == "decision" && n.label.starts_with("цикл")));
        assert!(flow.edges.iter().any(|e| e.label == Some("да")));
        assert!(flow.nodes.iter().any(|n| n.kind == "terminal"));
    }
    #[test]
    fn python_else_and_cpp_switch_create_alternate_routes() {
        let py = build("def choose(x):\n if x: return 1\n else: return 2", "python").unwrap();
        assert!(py.edges.iter().any(|e| e.label == Some("да")));
        assert!(py.edges.iter().any(|e| e.label == Some("нет")));
        let cpp = build(
            "int f(int x){switch(x){case 0:return 1;case 1:return 2;default:return 3;}}",
            "cpp",
        )
        .unwrap();
        assert!(cpp.nodes.iter().any(|n| n.label.starts_with("выбор")));
        assert!(
            cpp.nodes
                .iter()
                .filter(|n| n.label.starts_with("вариант"))
                .count()
                >= 2
        );
    }
    #[test]
    fn parses_cpp_and_rust_control_syntax() {
        for (src, lang) in [
            (
                "int f(int n) { if (n) { return n; } while (n) { n--; } return 0; }",
                "cpp",
            ),
            (
                "fn f(mut n:i32) { if n>0 { n-=1; } loop { break; } }",
                "rust",
            ),
        ] {
            let flow = build(src, lang).unwrap();
            assert!(
                flow.nodes.iter().any(|n| n.kind == "decision"),
                "no decision node for {lang}; got {} blocks",
                flow.nodes.len()
            );
            assert!(flow.nodes.iter().any(|n| n.kind == "terminal"));
            assert!(flow
                .edges
                .iter()
                .all(|e| e.from < flow.nodes.len() && e.to < flow.nodes.len()));
        }
    }
}

use crate::ai::Recognition;

pub fn classify(source: &str, language: &str) -> Option<Recognition> {
    let tree = parse(source, language).ok()?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut functions = vec![];
    collect_kinds(
        root,
        &["function_definition", "function_item"],
        &mut functions,
    );
    if functions.len() > 1 {
        return None;
    }
    let scope = functions.last().copied().unwrap_or(root);
    let name = scope
        .child_by_field_name("name")
        .or_else(|| {
            scope
                .child_by_field_name("declarator")?
                .child_by_field_name("declarator")
        })
        .and_then(|n| n.utf8_text(source.as_bytes()).ok());
    let mut stack = vec![scope];
    let mut ids = std::collections::HashSet::new();
    let mut fields = std::collections::HashSet::new();
    let mut loops = 0;
    let mut indexed = 0;
    let mut recursive = 0;
    let mut lower_partition = false;
    let mut upper_partition = false;
    let mut compare = false;
    let mut writes = false;
    while let Some(n) = stack.pop() {
        if matches!(n.kind(), "attribute" | "field_expression") {
            if let Some(field) = n
                .child_by_field_name("attribute")
                .or_else(|| n.child_by_field_name("field"))
            {
                fields.insert(field.utf8_text(source.as_bytes()).ok()?);
            }
        }
        match n.kind() {
            "if_clause" if n.parent().is_some_and(|p| p.kind() == "list_comprehension") => {
                if let Some(condition) = named_child_kind(n, "comparison_operator") {
                    let operands = named_children(condition);
                    if operands.len() == 2
                        && operands[1].utf8_text(source.as_bytes()).ok() == Some("pivot")
                    {
                        let operator = source
                            .get(operands[0].end_byte()..operands[1].start_byte())?
                            .trim();
                        lower_partition |= operator == "<";
                        upper_partition |= operator == ">";
                    }
                }
            }
            "identifier" | "field_identifier" | "type_identifier" => {
                ids.insert(n.utf8_text(source.as_bytes()).ok()?);
            }
            "for_statement" | "while_statement" | "for_expression" | "while_expression"
            | "for_range_loop" => loops += 1,
            "subscript" | "subscript_expression" | "index_expression" => indexed += 1,
            "call" | "call_expression"
                if name.is_some()
                    && n.child_by_field_name("function")
                        .and_then(|f| f.utf8_text(source.as_bytes()).ok())
                        == name =>
            {
                recursive += 1
            }
            "comparison_operator" | "binary_expression" => {
                compare |= n.utf8_text(source.as_bytes()).ok()?.contains(['<', '>'])
            }
            "assignment" | "assignment_expression" => {
                writes |= n
                    .child_by_field_name("left")
                    .is_some_and(|a| a.utf8_text(source.as_bytes()).unwrap_or("").contains('['))
            }
            "comment" | "string" | "string_literal" => continue,
            _ => {}
        }
        stack.extend(named_children(n));
    }
    let has = |names: &[&str]| names.iter().any(|n| ids.contains(n));
    let traversal = indexed > 0 && has(&["seen", "visited", "explored"]) && loops > 0;
    let (algorithm, variant, structure, view, alt) = if traversal
        && (fields.contains("popleft")
            || fields.contains("pop_front")
            || (fields.contains("front") && fields.contains("pop")))
    {
        ("BFS", "FIFO", "graph", "graph", "list")
    } else if traversal
        && (recursive > 0
            || (has(&["pop"]) && has(&["append", "push"]) && has(&["stack", "Stack"])))
    {
        (
            "DFS",
            if recursive > 0 { "recursive" } else { "LIFO" },
            "graph",
            "graph",
            "call_stack",
        )
    } else if (fields.contains("left") || fields.contains("right"))
        && recursive > 0
        && indexed == 0
        && !has(&["mid", "middle"])
    {
        ("Tree traversal", "recursive", "tree", "tree", "call_stack")
    } else if fields.contains("next") && loops > 0 && has(&["Node", "head", "value"]) {
        ("Traversal", "iterative", "linked list", "list", "flowchart")
    } else if recursive >= 2 && indexed > 0 && lower_partition && upper_partition {
        (
            "Quick Sort",
            "recursive partition",
            "array",
            "array",
            "call_stack",
        )
    } else if loops >= 2 && indexed >= 3 && compare && (writes || has(&["swap"])) {
        ("Sorting", "comparison", "array", "array", "flowchart")
    } else if recursive > 0 {
        if recursive > 1 && indexed >= 2 {
            return None;
        }
        ("Recursion", "recursive", "stack", "call_stack", "flowchart")
    } else {
        return None;
    };
    Some(Recognition {
        algorithm: algorithm.into(),
        variant: variant.into(),
        data_structure: structure.into(),
        visualization: view.into(),
        alternatives: vec![alt.into()],
    })
}

#[cfg(test)]
mod classification_tests {
    use super::classify;
    #[test]
    fn recognizes_recursive_partition_sort_instead_of_generic_recursion() {
        let source = r#"def quick_sort(arr):
    if len(arr) <= 1:
        return arr
    pivot = arr[len(arr) // 2]
    left = [x for x in arr if x < pivot]
    middle = [x for x in arr if x == pivot]
    right = [x for x in arr if x > pivot]
    return quick_sort(left) + middle + quick_sort(right)

for data in [[], [-5, 10, -3, 0, 8, -10]]:
    assert quick_sort(data) == sorted(data)
"#;
        let result = classify(source, "python").unwrap();
        assert_eq!(result.algorithm, "Quick Sort");
        assert_eq!(result.visualization, "array");
    }

    #[test]
    fn distinguishes_frontier_operations() {
        for (op, expected) in [("pop", "DFS"), ("popleft", "BFS")] {
            let source=format!("while stack:\n v=stack.{op}()\n for w in adj[v]:\n  if w not in visited: stack.append(w)");
            assert_eq!(classify(&source, "python").unwrap().algorithm, expected);
        }
    }
    #[test]
    fn avoids_guessing_from_comments_and_unrelated_names() {
        assert!(classify("# BFS queue.popleft()\nvisited = graph[0]", "python").is_none());
        assert!(classify("def a(): return 1\ndef b(): return b()", "python").is_none());
    }
}
