return {
	{
		"williamboman/mason.nvim",
		opts = {},
	},
	{
		"neovim/nvim-lspconfig",
		dependencies = {
			{
				"mrcjkb/rustaceanvim",
				version = "^5",
				ft = { "rust" },
			},
			{
				"j-hui/fidget.nvim",
				-- opts = {},
			},
			{
				"folke/lazydev.nvim",
				ft = "lua",
				opts = {
					library = {
						-- See the configuration section for more details
						-- Load luvit types when the `vim.uv` word is found
						{ path = "${3rd}/luv/library", words = { "vim%.uv" } },
					},
				},
			},
			{ "saghen/blink.cmp" },
		},
		config = function()
			local diagnostic_icons = {
				Error = "󰅚 ",
				Warn = "󰀪 ",
				Info = "•",
				Hint = "•",
			}

			vim.diagnostic.config({
				float = {
					source = true,
					severity_sort = true,
				},
				virtual_text = {
					severity = { min = vim.diagnostic.severity.HINT },
				},
				underline = true,
				severity_sort = true,
				signs = {
					text = {
						[vim.diagnostic.severity.ERROR] = diagnostic_icons.Error,
						[vim.diagnostic.severity.WARN] = diagnostic_icons.Warn,
						[vim.diagnostic.severity.INFO] = diagnostic_icons.Info,
						[vim.diagnostic.severity.HINT] = diagnostic_icons.Hint,
					},
					numhl = {
						[vim.diagnostic.severity.ERROR] = "DiagnosticSignError",
						[vim.diagnostic.severity.WARN] = "DiagnosticSignWarn",
					},
				},
			})

			vim.api.nvim_create_autocmd("LspAttach", {
				group = vim.api.nvim_create_augroup("MgLspConfig", {}),
				callback = function(ev)
					local opts = { noremap = true, silent = true, buffer = ev.buf }

					vim.keymap.set("n", "gD", vim.lsp.buf.declaration, opts)
					vim.keymap.set("n", "gd", vim.lsp.buf.definition, opts)
					vim.keymap.set("n", "gi", vim.lsp.buf.implementation, opts)
					vim.keymap.set("n", "gt", vim.lsp.buf.type_definition, opts)
					vim.keymap.set("n", "<leader>rn", vim.lsp.buf.rename, opts)

					vim.keymap.set("n", "<leader>e", vim.diagnostic.open_float)
					vim.keymap.set("n", "[g", function()
						vim.diagnostic.jump({ count = -1, float = true })
					end)
					vim.keymap.set("n", "]g", function()
						vim.diagnostic.jump({ count = 1, float = true })
					end)
					vim.keymap.set("n", "K", vim.lsp.buf.hover, opts)
					vim.keymap.set("n", "<leader>do", vim.lsp.buf.code_action, opts)

					vim.keymap.set("i", "<C-j>", vim.lsp.inline_completion.get, opts)
				end,
			})

			local capabilities = require("blink.cmp").get_lsp_capabilities()

			vim.lsp.config("*", {
				capabilities = capabilities,
			})

			vim.lsp.config("tailwindcss", {
				settings = {
					tailwindCSS = {
						classFunctions = { "cva", "clsx", "cn" },
					},
				},
			})

			local native_tsc = vim.lsp.config.tsc
			local function has_effect_tsrs(root)
				local ok, package = pcall(function()
					return vim.json.decode(table.concat(vim.fn.readfile(root .. "/package.json"), "\n"))
				end)
				return ok
					and type(package) == "table"
					and type(package.devDependencies) == "table"
					and type(package.devDependencies["@effect/tsgo"]) == "string"
					and type(package.scripts) == "table"
					and type(package.scripts.typecheck) == "string"
					and package.scripts.typecheck:match("^effect%-tsgo%s+tsrs%s")
					and vim.fn.executable(root .. "/node_modules/.bin/effect-tsgo") == 1
			end

			-- TypeScript servers can ask Neovim to watch virtual bundled:// libs.
			vim.lsp.config("tsc", {
				root_dir = function(bufnr, on_dir)
					local root = vim.fs.root(bufnr, function(name, path)
						return name == "package.json" and has_effect_tsrs(vim.fs.dirname(path))
					end)
					if root then
						return on_dir(root)
					end
					return native_tsc.root_dir(bufnr, on_dir)
				end,
				cmd = function(dispatchers, config)
					local root = config.root_dir
					if root and has_effect_tsrs(root) then
						return vim.lsp.rpc.start(
							{ root .. "/node_modules/.bin/effect-tsgo", "tsrs", "--lsp", "--stdio" },
							dispatchers,
							{ cwd = root }
						)
					end
					return native_tsc.cmd(dispatchers, config)
				end,
				capabilities = {
					workspace = {
						didChangeWatchedFiles = { dynamicRegistration = false },
					},
				},
			})

			vim.lsp.enable({
				"astro",
				"jdtls",
				"lua_ls",
				"prismals",
				"pylsp",
				"rust_analyzer",
				"tailwindcss",
				"texlab",
				"tsc",
				"oxlint",
			})
		end,
	},
}
