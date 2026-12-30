use std::{env, fs, io::{Read, Write}, process, thread, time::Duration};

fn json_text(value: &str) -> String {
    let mut out = String::from("\"");
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if ch.is_control() => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('\"');
    out
}

fn status_json() -> String {
    format!(
        "{{\"ok\":true,\"result\":{{\"runtime\":{{\"state\":\"ready\",\"reachable\":true}},\"padding\":\"{}\"}}}}",
        "x".repeat(26000)
    )
}

fn chat_id(index: usize) -> String {
    format!("00000000-0000-4000-8000-{:012x}", index)
}

fn bot_chats_json(name: &str) -> String {
    let mut chats = String::new();
    for index in 0..700 {
        chats.push_str(&format!(
            "{{\"id\":\"{}\",\"title\":\"chat {index}\",\"home\":false,\"closed\":false,\"padding\":\"{}\"}},",
            chat_id(index),
            "y".repeat(120)
        ));
    }
    chats.push_str("{\"id\":\"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\",\"title\":\"Home\",\"home\":true,\"closed\":false}");
    format!(
        "{{\"ok\":true,\"result\":{{\"bot\":{},\"chats\":[{}]}}}}",
        json_text(name),
        chats
    )
}

fn send_success() -> String {
    "{\"id\":\"11111111-1111-4111-8111-111111111111\",\"ok\":true,\"result\":{\"accepted\":true}}".to_owned()
}

fn send_failure(code: &str, effects: bool, message: &str) -> String {
    let effects = if effects { "true" } else { "false" };
    format!(
        "{{\"id\":\"22222222-2222-4222-8222-222222222222\",\"ok\":false,\"error\":{{\"code\":{},\"message\":{},\"data\":{{\"effectsApplied\":{effects}}}}}}}",
        json_text(code),
        json_text(message)
    )
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let dir = env::var("MOCK_ORCA_DIR").expect("MOCK_ORCA_DIR");
    let dir = std::path::Path::new(&dir);
    let args_json = args.iter().map(|x| json_text(x)).collect::<Vec<_>>().join(",");
    let line = format!("{{\"args\":[{}],\"input\":{}}}\n", args_json, json_text(&input));
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("invocations.jsonl"))
        .unwrap()
        .write_all(line.as_bytes())
        .unwrap();
    let mode = fs::read_to_string(dir.join("mode.txt")).unwrap_or_default();
    let mode = mode.trim();
    let key = args.join(" ");
    if mode == "hang" && key.starts_with("agent send") {
        loop {
            thread::sleep(Duration::from_secs(60));
        }
    }
    let mut code = 0;
    let stdout = if args.first().map(String::as_str) == Some("status") {
        let out = status_json();
        let _ = fs::write(dir.join("status-size.txt"), out.len().to_string());
        out
    } else if args.first().map(String::as_str) == Some("bot")
        && args.get(1).map(String::as_str) == Some("chats")
    {
        let bot = args
            .windows(2)
            .find(|pair| pair[0].as_str() == "--bot")
            .map(|pair| pair[1].clone())
            .unwrap_or_default();
        let out = bot_chats_json(&bot);
        let _ = fs::write(dir.join("bot-chats-size.txt"), out.len().to_string());
        out
    } else if args.first().map(String::as_str) == Some("agent")
        && args.get(1).map(String::as_str) == Some("send")
    {
        match mode {
            "fail" => {
                code = 7;
                send_failure("mock_send_failed", false, &"mock send failure ".repeat(120))
            }
            "uncertain-fail" => {
                code = 1;
                send_failure("send_unconfirmed", true, "send was possibly applied before the reply was lost")
            }
            "ok-false-exit0-effects-false" => send_failure("agent_unknown", false, "unknown agent"),
            "ok-false-exit1-effects-false" => {
                code = 1;
                send_failure("agent_unknown", false, "unknown agent")
            }
            _ => send_success(),
        }
    } else {
        "{\"ok\":true,\"result\":{\"accepted\":true}}".to_owned()
    };
    println!("{stdout}");
    process::exit(code);
}
