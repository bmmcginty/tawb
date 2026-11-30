require "json"
require "time"
require "./actions"
require "./settings"
require "./views"

module Tawb
  # A filter boundary: live browser HTML goes to a process on stdin and inert
  # HTML comes back on stdout. No shell is involved.
  module HtmlPipe
    TIMEOUT             = 15.seconds
    MAX_BYTES           = 32 * 1024 * 1024
    SERIALIZE_LIVE_HTML = Actions.asset_source(
      {{ read_file("#{__DIR__}/../../assets/serialize_live_html.js") }})
    EXTRACT_FILTERED_HTML = Actions.asset_source(
      {{ read_file("#{__DIR__}/../../assets/extract_filtered_html.js") }})

    record Command, executable : String, arguments : Array(String)

    def self.command(spec : String, url : String, title : String) : Command
      words = Settings.split(spec)
      raise ArgumentError.new("--reader-command cannot be empty") if words.empty? || words[0].empty?
      replace = ->(word : String) { word.gsub("{url}", url).gsub("{title}", title) }
      Command.new(replace.call(words[0]), words[1..].map { |word| replace.call(word) })
    end

    def self.run(spec : String, html : String, url : String, title : String,
                 env : Hash(String, String) = ENV.to_h,
                 timeout : Time::Span = TIMEOUT) : String
      invocation = command(spec, url, title)
      child_env = env.merge({"TAWB_PAGE_URL" => url, "TAWB_PAGE_TITLE" => title})
      executable = resolve_executable(invocation.executable, child_env["PATH"]? || "")
      raise IO::Error.new("Reader command not found: #{invocation.executable}") unless executable
      process = begin
        Process.new(executable, invocation.arguments, env: child_env,
          input: Process::Redirect::Pipe, output: Process::Redirect::Pipe,
          error: Process::Redirect::Pipe)
      rescue error : File::NotFoundError
        raise IO::Error.new("Reader command not found: #{invocation.executable}")
      end

      output_channel = Channel(String).new(1)
      error_channel = Channel(String).new(1)
      status_channel = Channel(Process::Status).new(1)
      spawn do
        begin
          process.input << html
        ensure
          process.input.close rescue nil
        end
      end
      spawn { output_channel.send(process.output.gets_to_end) }
      spawn { error_channel.send(process.error.gets_to_end) }
      spawn { status_channel.send(process.wait) }

      status = select
      when answer = status_channel.receive
        answer
      when timeout(timeout)
        process.terminate rescue nil
        raise IO::Error.new("Reader command timed out after #{timeout.total_seconds.to_i} seconds")
      end
      output = output_channel.receive
      diagnostic = error_channel.receive
      if output.bytesize > MAX_BYTES
        raise IO::Error.new("Reader command output exceeded #{MAX_BYTES // 1024 // 1024} MB")
      end
      unless status.success?
        first = diagnostic.strip.lines.first?
        detail = first && !first.empty? ? ": #{first}" : ""
        raise IO::Error.new("Reader command exited with status #{status.exit_code}#{detail}")
      end
      raise IO::Error.new("Reader command returned no HTML") if output.strip.empty?
      output
    end

    private def self.resolve_executable(command : String, path : String) : String?
      return command if command.includes?('/') && File.file?(command)
      path.split(':').each do |directory|
        candidate = File.join(directory.empty? ? "." : directory, command)
        return candidate if File.file?(candidate)
      end
      nil
    end

    def self.blocks(page : Engine::Page, html : String, url : String) : Array(JSON::Any)
      entries = page.evaluate(EXTRACT_FILTERED_HTML, JSON::Any.new({
        "html" => JSON::Any.new(html), "url" => JSON::Any.new(url),
      })).as_a
      RenderHtml.blocks(entries, nil).map do |block|
        object = block.as_h
        if item = object["item"]?.try(&.as_h?)
          item["synthetic"] = JSON::Any.new(true)
          item.delete("renderIndex")
          item.delete("frame")
        end
        block
      end
    end
  end
end
