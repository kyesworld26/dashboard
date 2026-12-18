# Load the host's normal interactive settings before shortening this console's prompt.
if [ -r /etc/bash.bashrc ]; then . /etc/bash.bashrc; fi
if [ -r /etc/bashrc ]; then . /etc/bashrc; fi
if [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
# Share the same history file as an SSH shell, including concurrent sessions.
HISTFILE="${HISTFILE:-$HOME/.bash_history}"
shopt -s histappend
__dashboard_history_sync() { history -a; history -n; }
if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == declare\ -a* ]]; then
  PROMPT_COMMAND+=(__dashboard_history_sync)
elif [ -n "${PROMPT_COMMAND-}" ]; then
  PROMPT_COMMAND="${PROMPT_COMMAND}"$'\n'"__dashboard_history_sync"
else
  PROMPT_COMMAND=__dashboard_history_sync
fi
PS1='\u@\h\$ '
